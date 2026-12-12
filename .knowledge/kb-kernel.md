# 纯函数层

`updated: 2026-12-12`

## 这个模块是干什么的

纯函数层是 `src/kernel/` 里的类型和纯函数。它不存任何东西。

它负责：

- 进程记录、阶段、输入、副作用、环境的类型。
- `start`、`decide`、`effectOf`：一条输入怎样改变进程记录和工作段，进程在等哪个副作用。
- 派生值：上下文用量、输出上限、换段阈值、待执行的工具调用、本段开始时间、最终回复、结束原因的文字。
- `buildContext`：模型请求。
- `observe`：投影。
- 工具描述：名称、参数、库内还是库外。包括会话快照里的工具定义。

它不负责：

- 读写库、处理输入的事务、同步待办副作用表：[kb-store.md](kb-store.md)。
- 读上下文文件、拼上下文视图：[kb-store.md](kb-store.md#上下文文件视图)。`reconfigure` 请求的校验和新快照的构造：[kb-service.md](kb-service.md#会话配置reconfigure)。
- 执行库外副作用：[kb-executor.md](kb-executor.md)。
- 工具的行为：[kb-tools.md](kb-tools.md)。记忆的语义和上限：[kb-memory.md](kb-memory.md)。
- 把投影格式化成文本：`self` 见 [kb-store.md](kb-store.md#self)，`tau ps` 见 [kb-service.md](kb-service.md#tau-ps-的文字格式)。

本页接管[设计稿](../docs/design/mvp.md)第 4.1 到 4.3 节和第 5 节的细节。纯度规则在 [AGENTS.md](../AGENTS.md)，由 `test/kernel-imports.test.ts` 检查（见 [D15](kb-decisions.md#d15-工具链没有构建步骤)）。

## 架构

### 状态

进程的状态 = 进程记录 + 当前工作段。两者都在库里。

```ts
interface Process {
  id: ProcessId;
  preset: PresetSnapshot;            // 会话快照：出生时由预设读成，之后属于这个会话（D71）
  next?: PresetSnapshot;             // 待换配置：换段时生效；没有就没有这个键
  createdAt: Instant;                // 毫秒时间戳
  segment: { seq: number; memoryView: string; contextView?: string };
  lastEffect: number;                // 最后发出的副作用编号，从 0 开始
  phase: Phase;
  parent?: ProcessId;                // 建好后不变；CLI 建的进程没有
  usage: Usage;                      // 累计用量；新进程全是 0
  since?: Instant;                   // 进入当前阶段、或发出当前副作用的时刻；旧记录没有
  jobs?: Job[];                      // 放手了、结果还没汇报的任务（D117）；没有任务就没有这个键
}

interface Job { n: number; command: string; startedAt: Instant; seen: number; stopping?: true }

interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number }

type Sender = { kind: "user" } | { kind: "process"; id: ProcessId; preset: string; reply?: { ended: Ended } };
interface Letter { from: Sender; content: Content[]; hops: number; replyTo?: ProcessId; handoff?: true }   // handoff：换段信，只由协议的 send 产生
type Content = TextContent | ImageContent;   // pi-ai 的类型

interface Turn { steps: number; queued: Letter[]; hops: number; replyTo: ProcessId[]; retry?: { kind: "empty" | "length" | "handoff" | "error"; n: number }; notices?: Notice[] }
interface Notice { n: number; command: string; log: string; outcome: JobOutcome }   // 运行中到的任务结果（D117）
type Purpose = "turn" | "handoff";

type Phase =
  | { tag: "idle"; ended?: Ended }   // ended 缺省：这个进程自己还没跑过一轮
  | { tag: "awaitingModel"; turn: Turn; purpose: Purpose }
  | { tag: "awaitingTool"; turn: Turn };

type Ended = "done" | "stepLimit" | "stopped" | { error: string };
```

- `PresetSnapshot` 有 `id`、`workdir`（通用预设 `check` 时可为空串，运行中的进程总是非空 Windows 绝对路径）、`model`（`<provider>/<model-id>`）、`tools`、`prompt`、`contextWindow`、`input`（模型能收的输入，`text` 和 `image` 的子集），还有可选的 `memory`（记忆库命名空间，[D112](kb-decisions.md#d112-预设工作目录与记忆库解耦自由组合长期-agent)；省略且 `tools` 含 `memory` 时 `memoryNs(preset)` 兼容旧快照退回 `id`）、可选的 `thinking`（pi-ai 的思考级别，预设没写就没有这个键）、可选的 `handoff`（换段阈值，正整数，单位 token，预设没写就没有这个键，见[换段阈值](#换段阈值)）、可选的 `options`（见[预设选项](#预设选项)）和可选的 `context`（上下文文件的路径，字符串数组，写的原样，没写就没有这个键，见[上下文文件](#上下文文件开段重读)）。`tools` 是 `read`、`write`、`edit`、`bash`、`memory`、`agents` 的子集：`agents` 是一组工具（`post`、`spawn`、`stop_process`），不是单个工具。`toolDefs` 是预设 `tools` 里写的工具定义（`ToolDef`：`name`、`description`、`parameters`、`command`、`timeout`、`output`，默认值已补上），按写的顺序；没用时是空数组。预设的 `tools` 一行里，内置工具进 `tools`，其余的名字都是工具定义，进 `toolDefs`（[D43](kb-decisions.md#d43-第-7-步前一半工具定义的格式读取和冻结)）。预设文件的格式见[设计稿第 2 节](../docs/design/mvp.md#2-预设)，工具定义的格式见 [kb-tools](kb-tools.md#工具定义)。
- 快照的键分两类（[D71](kb-decisions.md#d71-会话配置reconfigure会话快照可改)）：调用参数是 `thinking`、`options`、`handoff`，改了立即生效；结构性字段是其余所有键（`id`、`workdir`、`model`、`tools`、`toolDefs`、`prompt`、`contextWindow`、`input`、`context`、`memory`），改了在换段时生效。规则见[流程：会话配置](#流程会话配置reconfigure)。
- `next` 是待换配置：`reconfigure` 改了结构性字段、又不能马上采用时，存在这里；换段被接受时它才变成 `preset`。没有待换配置时没有这个键。投影的 `self.pending` 列出它和 `preset` 差在哪些字段。`fork` 不复制它。
- `segment.memoryView` 是开段那一刻的记忆视图，`segment.contextView` 是开段那一刻的上下文视图（[上下文文件](#上下文文件开段重读)）。以后算不出来，所以存。`contextView` 缺省和空串都表示没有上下文文件。开段指建进程和每次换段被接受。
- `turn.steps` 必须存：一轮可以跨越换段。
- `turn.retry` 只在重发期间有值：失败的种类和这一种已经重发了几次（[重发](#重发d92)）。好的回复被接受时去掉，所以 `awaitingTool` 和新一轮的 `turn` 里没有它。旧记录没有这个键。
- `turn.queued` 存信件原样，写进段时才渲染。`turn.hops` 是本轮已经写进段的信的最大跳数，`turn.replyTo` 是本轮结束时要寄回信的进程，去重。并进 `turn` 的规则见[回信](#回信)。
- `Letter.hops` 是这封信被进程之间的信一路引出来的跳数。CLI 寄来的信 `hops` 为 0，没有 `replyTo`。`replyTo` 有值时，处理这封信的那一轮结束时把最终回复寄给它。
- `since`（D64 第 4 组）：`start`、`fork` 写建进程的时刻；`enter`（发出副作用、进入等待阶段）和 `endTurn`（回到 `idle`）写 `env.now`，`decide` 仍是纯函数。运行中排队的信、空闲时的 `stop`、编号对不上被忽略的结果都不动它。模型出错或被停止时段里不写消息，进入 `idle` 的时刻从段里算不出来，所以存。结束时有排队的信、接着开新一轮，走 `enter`，是新一轮发出调用的时刻。投影的 `ProcessView.since` 照抄它，旧记录没有就没有这个键。
- `jobs` 和 `turn.notices`（[D117](kb-decisions.md#d117-任务命令从出生就是任务内核记住它结果走运行循环回来)）：放手了的任务记在 `jobs` 里，运行中到的任务结果排在 `turn.notices` 里。规则见[任务和通知](#任务和通知d117)。
- `parent` 由 `spawn` 设置，投影会带出来。`usage` 的累加规则见[累计用量](#累计用量)。
- `purpose` 存在阶段里：它保存进入等待时的决定。
- 进程在等的副作用编号就是 `lastEffect`，阶段里不另存。
- 工作段的消息是 pi-ai 的 `UserMessage`、`AssistantMessage`、`ToolResultMessage`。
- `Memory` 接口的类型也在 `types.ts`。语义见 [kb-memory.md](kb-memory.md#接口)。

### 输入、副作用、环境

```ts
type Input =
  | { kind: "letter"; letter: Letter }
  | { kind: "modelResult"; n: number; outcome: { status: "ok"; message: AssistantMessage } | { status: "interrupted" } }
  | { kind: "toolResult"; n: number; outcome: { status: "ok"; content: ToolResultContent; calls?: DeclaredCall[]; job?: JobReport } | { status: "interrupted" } }
  | { kind: "jobResult"; job: number; log: string; outcome: JobOutcome }   // 执行器看着的任务结束了（D117）
  | { kind: "jobStop"; job: number }                                        // 要结束一个任务（D117）
  | { kind: "stop" }
  | { kind: "reconfigure"; preset: PresetSnapshot };   // 新的会话快照，服务算好、已过启动检查（D71）

interface ToolResultContent { content: Content[]; isError: boolean }
interface DeclaredCall { name: string; arguments: Record<string, unknown> }
type JobReport = { n: number; state: "running"; seen: number } | { n: number; state: "ended" };
type JobOutcome = { status: "exited"; code: number; ms: number; tail: string } | { status: "stopped"; ms: number; tail: string } | { status: "lost" };

type Effect =
  | { kind: "callModel"; n: number; purpose: Purpose }
  | { kind: "runTool"; n: number; call: ToolCall };

interface Env { now: Instant; memoryView: string; fresh?: { memoryView: string; contextView?: string } }
```

- 输入不带 ID 和时间。事务保证恰好处理一次，时间来自 `Env.now`。
- 模型失败写在助手消息的 `stopReason` 和 `errorMessage` 里，没有单独的输入。
- 工具失败是工具结果的 `isError`。
- `calls` 只由执行器原样转交工具定义 content 输出里的声明；存储层在 `decide` 之前执行并去掉它，`decide` 不读它（[kb-store](kb-store.md#声明的库内动作)）。
- `job` 由执行器原样转交三个任务工具的结果，`decide` 核对以后才认；`jobResult`、`jobStop` 的规则见[任务和通知](#任务和通知d117)。
- `Env.memoryView` 是这个进程的记忆库现在的视图，没有记忆库时为空。`decide` 只在开段时用它。
- `Env.fresh` 是“可能被采用的那份快照”的开段视图：记忆视图和上下文视图。`decide` 在两处用它：`reconfigure` 直接采用快照，换段被接受。存储层只在需要的两种输入上算，别的输入没有这个键（算在哪、读什么见 [kb-store](kb-store.md#处理一条输入读什么)）。`contextView` 缺省表示没有上下文文件。`env.fresh` 缺省时 `decide` 不抛错：记忆视图用 `env.memoryView`，没有上下文视图。出生处（`start`）的上下文视图不放进 `Env`，是 `start` 的第 4 个参数：`env.fresh` 只用于换配置和换段。`reconfigure` 输入的字段名叫 `preset`，不叫 `process`（见[坑点](#坑点)）。

### 函数

| 函数 | 文件 | 做什么 |
|---|---|---|
| `start(id, preset, env, contextView = "")` | `decide.ts` | 建一个 `idle` 进程：段号 1，`lastEffect` 为 0，`createdAt` 取自 `env`。记忆视图取 `env.memoryView`，上下文视图是第 4 个参数；两个视图都由调用方读好交给它，不在纯函数层读。`contextView` 是空串（缺省）时 `segment` 里没有这个键 |
| `fork(id, source, seg, before, now, to?)` | `decide.ts` | 从源进程的当前段分叉出新进程：返回 `{ process, messages }`，规则见 [fork](#fork)。带 `to`（新预设的快照、记忆视图，和可选的上下文视图）是换角色。不合格就抛错 |
| `decide(p, seg, input, env)` | `decide.ts` | 返回 `{ process, append, out }`，不发出副作用。`out` 是要寄的回信：`{ to, letter }[]`。七种输入都在一个穷尽的 `switch` 里 |
| `effectOf(p, seg)` | `decide.ts` | `idle`：`null`。`awaitingModel`：`callModel(lastEffect, purpose)`。`awaitingTool`：`runTool(lastEffect, 第一个待执行的调用)` |
| `hurried(p)` | `decide.ts` | 进程是 `awaitingTool` 且 `turn.queued` 不空时为真，否则为假。纯函数，不读段。服务的 `pump` 和执行器开始副作用时靠它决定要不要催等着的 `bash` 和 `job_wait`；通知不在 `queued` 里，不催（[D104](kb-decisions.md#d104-bash-前台等待时有信排队最多再等-1-秒就转后台)） |
| `buildContext(p, seg)`、`tailStart(seg)`、`omitOldImages(messages)` | `context.ts` | 模型请求（交接请求放不下时缩短，[阈值高过 T0](#阈值高过-t0d118)）；段末用户消息的起点；请求里成批省略旧图 |
| `sameErrors(seg)`、`loopNote(seg)` | `loop.ts` | 段末连续相同的错误步数、工具名和错误；请求末尾的提示文字（D108） |
| `observe(p, seg, siblings, now)` | `observe.ts` | 投影 |
| `memoryNs(preset)`、`toolsFor(preset)`、`findTool(preset, name)`、`renamed`、`unknownTool` | `tools.ts` | 记忆库命名空间（D112）；工具描述，含工具定义 |
| `contextUsed`、`messageBytes`、`tokens`、`outputMax`、`handoffThreshold`、`handoffRequestMax`、`requestOutputMax`、`resultReserve`、`fixedTokens`、`limits`、`startError`、`newSegmentUsed`、`pendingCalls`、`handoffRequested`、`segmentStartedAt`、`usageOf`、`clip`、`utf8Bytes` | `derive.ts` | 派生值和字节工具 |
| `finalReply(seg)`、`endedText(ended)`、`endedReason(error)` | `derive.ts` | [最终回复](#最终回复)；[结束原因的文字](#结束原因的文字) |

``decide` 的输出约定：

- `append` 一律写进 `process.segment.seq` 那一段。
- 段号最多加一。段号变了，`append` 就是新段的全部消息。
- 交接回复不写进旧段。换段前已有要追加的消息时，`decide` 抛错。所以一次只写一段。
- 只有 `enter` 让 `lastEffect` 加一。一次 `decide` 最多进入一次等待阶段。
- `out` 是要寄出的回信，只在 `endTurn` 里产生，规则见[回信](#回信)。存储层在同一个事务里把它们放进收件人的信箱（[kb-store](kb-store.md#处理一条输入)）。`decide` 自己不碰信箱。

`buildContext`：

- 系统提示词由四部分连接：预设提示词；`工作目录：<workdir>`（反斜杠换成正斜杠，`D:\x` 写成 `D:/x`，UNC 写成 `//server/share`；快照里的 `workdir` 不变，[D106](kb-decisions.md#d106-使用反馈弱模型把盘符路径拼成-ddx)）；上下文视图不为空时，`## 上下文文件（开段时的快照）` 加视图；记忆视图不为空时，`## 记忆索引（开段时的快照）`、一行说明每列、再加视图。`systemPrompt(p)` = 固定部分（前两项）+ 上下文一节 + 记忆一节，上下文在记忆前面。每一节是空行、标题、空行、视图；标题常量放在 `context.ts`，和 `MEMORY_HEADING` 并排。记忆一节的标题带那行说明：`## 记忆索引（开段时的快照）`、空行、`每行：键 | 更新日期（UTC） | 值的字节数 | 摘要。要看值，用 memory_get。`、空行（[D81](kb-decisions.md#d81-记忆视图改成索引键更新日期字节数摘要)）。视图取自 `p.segment`。
- 工具：`toolDescriptions(preset)`，只放 `name`、`description`、`parameters`。工具定义的 `command`、`timeout`、`output` 不给模型。交接调用带同样的工具，请求前缀不变。
- 消息就是工作段。`awaitingModel(handoff)` 时：
  - 去掉段末连续的用户消息（从 `tailStart` 起）。下标 0 总保留：第一条消息是写交接说明的依据。段末没有用户消息时什么都不去掉。
  - 末尾加一条不入库的用户消息 `HANDOFF_INSTRUCTION`。时间戳取保留下来的最后一条消息的，段空时取 `createdAt`。`turn.retry` 有值时（不看 `kind`），这条消息在指令后面空一行，接 `HANDOFF_RETRY`。
  - 整个请求超过 `handoffRequestMax` 时只缩请求，段不变（[阈值高过 T0](#阈值高过-t0d118)）。
- `awaitingModel(turn)` 且 `turn.retry` 的 `kind` 是 `empty` 或 `length` 时，末尾加一条不入库的用户消息 `EMPTY_REPLY_NOTE` 或 `LENGTH_NOTE`，时间戳取段里最后一条的，段空时取 `createdAt`。`kind` 是 `error` 时不加，请求和第一次一字不差。没有 `retry` 时请求没有这一条。
- `awaitingModel(turn)` 且没有加上一条的提示（没有 `retry`，或 `kind` 是 `error`）时，如果段末连续 `LOOP_NOTE_AT` 步相同，末尾加一条不入库的用户消息 `loopNote`（D108），时间戳取法同上。一步是一条带工具调用的助手消息加紧跟它的工具结果；两步相同是工具名依次相同（不比参数和助手的文字）、结果依次相同（`isError` 和内容），并且至少有一个错误结果。从段末往前数，遇到用户消息、没有工具调用的助手消息或不同的一步就停；段末那一步没有错误就不加。提示里的工具名去重，按出现顺序用“、”连，截到 200 字节；错误取第一个错误结果的第一个非空文字行（没有文字写“（没有文字）”），截到 300 字节；截短按码点，末尾加 …，… 也算在内。D92 的提示优先，同一次请求只加一条；交接请求不加。不入库：段和阈值不变，模型一换做法，下一次请求就没有它；带提示那次回复的用量多算最多 `LOOP_NOTE_MAX_BYTES` 换成的 token，只会让换段早一点（证明第 9 条）。提示每次请求都在最后一条消息上，打转期间会让按“最后一条消息”打断点的提示缓存（Anthropic 格式）接不上，这一段按全价计（D108 的代价）。实现在 `loop.ts`，不放进 `derive.ts`：`derive.ts` 导入 `context.ts`，放进去会成环。
- 去掉的消息在换段成功时原样带到新段（见[流程：换段](#流程换段)）。为什么不能带进交接请求，见坑点。

### fork

`fork(id, source, seg, before, now, to?)` 是纯函数：从源进程当前段分叉出一个新进程。它不是处理一条输入，不经过 `decide`。协议请求和事务见 [kb-service](kb-service.md#线协议srcprotocolts)、[kb-store](kb-store.md#存储事务)，为什么在内核见 [D49](kb-decisions.md#d49-fork-进内核)，换角色见 [D52](kb-decisions.md#d52-fork-带-preset给进程换角色)。

新进程：

- 预设快照：原样复制源进程的 `preset`（含 `toolDefs`、`input`、`thinking`、`handoff`、`options`、`context`），不重读预设文件。只复制 `preset`，不复制 `next`：新进程没有待换配置，用的是源进程现在的快照。对象用字面量建，不展开源进程的记录。
- 第 1 段：`before` 是当前段里一条用户消息的段内序号，也就是 `history` 每行的 `seq`。带 `before` 时，消息是序号小于 `before` 的全部消息；不带时是当前段的全部消息。原样复制，图片的 `blob:` 引用照用。
- `segment.memoryView` 和 `segment.contextView`：复制源进程当前段的，所以系统提示词和源进程一样。
- 阶段：带 `before` 时是不带结束原因的 `idle`。不带时复制源进程的 `idle`（含结束原因），下一封信前面的“上一轮的说明”就和源进程一样。
- 没有 `parent`，`usage` 从 0 开始，`createdAt` 是 `now`。
- `lastEffect` 沿用源进程的，不从 0 起：复制来的段里出现的任务号都不大于它，新进程自己的副作用编号都比它大，不会撞（[任务和通知](#任务和通知d117)的规则 9）。`jobs` 不复制。
- 只复制当前段，不复制旧段。

拒绝（抛错）：

- 带 `before`：`before` 超出当前段的范围，或者那条消息不是用户消息。在一条用户消息之前切，前面一定停在一轮的结尾或一批工具结果之后（工具结果都在安全点之前写完或补完），所以源进程正在运行也能 fork。
- 不带 `before`：源进程不是 `idle`。运行中的段末尾可能是一条还没有结果的工具调用。

启动检查（[启动检查和交接以后的检查](#启动检查和交接以后的检查)）在存储层做，和 `start`、`spawn` 一样。

#### 带 `to`：换角色

不带 `to` 时上面都不变。带 `to = { preset, memoryView, contextView? }` 时，新进程带着完整上下文换预设，调用方在纯函数层之外读好 `to`：

- `preset` 是新预设的快照，`segment.memoryView` 是 `to.memoryView`，`segment.contextView` 是 `to.contextView`，都不用源进程的。`to.contextView` 可以不给，空串也一样：新进程没有 `segment.contextView` 这个键，不退回去用源进程的。其余字段和消息的取法同上，`before` 的规则也同上。
- 新模型不收图片（`preset.input` 不含 `image`）：复制的用户消息和工具结果里，每张图在原位置换成 `IMAGE_UNSUPPORTED`，和同一条消息里的文字用换行连成一段。用户消息成字符串，工具结果成一个文本块，所以[消息的两种形状](#消息的两种形状)不变。没有图片的消息原样；新模型收图片也原样。换段时采用待换配置，带过去的用户消息也用同一段代码（[换段时采用待换配置](#换段时采用待换配置)）。
- 大小检查：不带锚点的估算 `estimatedUsed`（系统提示词、工具描述和全段按 `BYTES_PER_TOKEN`，图片按 `IMAGE_TOKENS`，按新进程算），要低于新预设的 `handoffThreshold`（含 `handoff`）。否则抛错，报出估算和阈值。不用 `contextUsed` 的用量锚点：锚点是旧模型、旧固定部分的用量，和新进程的请求对不上。超过阈值时第一次调用就是交接调用，带着整段，换到小窗口会失败，所以在这里拒绝。

### 预设选项

- 预设的 `options` 是一行 JSON 对象，不超过 `OPTIONS_MAX_BYTES`（4096 字节，按字节算），读进会话快照的 `options`。`{}` 等于不写，快照里没有这个键。类型是 `PresetOptions`，从 pi-ai 的 `SimpleStreamOptions` 里 `Pick`。
- 检查在 `loadPreset`，所以 `start`、`fork`、`spawn`、`check` 的拒绝一致。白名单和类型：`temperature`（有限数）、`cacheRetention`（`none`、`short`、`long`）、`transport`（`sse`、`websocket`、`websocket-cached`、`auto`）、`timeoutMs` 和 `websocketConnectTimeoutMs`（正整数）、`maxRetryDelayMs`（非负整数）、`metadata`（对象）、`thinkingBudgets`（键 `minimal`、`low`、`medium`、`high`，值正整数）、`samplingParams`（对象，不许有请求结构键和输出上限键，清单在 `presets/load.ts`）。
- 白名单外的键报键名和类别：内核管的（`signal`、`sessionId`、`maxTokens`、`maxRetries`、`reasoning`）、一轮的语义（`toolChoice`、`deferred`）、凭据（`apiKey`、`headers`、`env`）、函数、`streamSimple` 不转发的（含 `serviceTier`）。
- `fork` 带新预设时用新预设的 `options`，不带时随快照原样复制。执行器的铺法见 [kb-executor](kb-executor.md#调用模型actionsts)。
- `reconfigure` 改 `options` 立即生效，不重读预设文件，白名单检查和这里同一个函数（[流程：会话配置](#流程会话配置reconfigure)）。

### 上下文文件（开段重读）

[D72](kb-decisions.md#d72-上下文文件开段重读)。快照的 `context` 是一组文件路径，写在预设文件头的 `context:` 一行（格式见[设计稿第 2 节](../docs/design/mvp.md#2-预设)）。

- 纯函数层不读文件。开段时，存储层把这些文件读成上下文视图，作为 `segment.contextView` 存下（怎么读、怎么拼见 [kb-store](kb-store.md#上下文文件视图)）。建进程和每次换段被接受时重读，所以文件改了，下一个工作段就看到新的。
- 视图在系统提示词里是一节，在记忆前面（见 [`buildContext`](#函数)）。
- 视图大小的上界是 `CONTEXT_VIEW_MAX_BYTES`，按整个视图的字节算：标题行、段间空行和各种说明都计入。它和记忆的上界一样进启动检查（[启动检查和交接以后的检查](#启动检查和交接以后的检查)）。
- 视图不并进 `fixedTokens`：固定部分是预设自己的，交接以后的检查要把固定部分、记忆、上下文各占多少分开报。
- 没声明 `context` 的快照，所有数字、报错文字和系统提示词，都和没有这个功能时一字不变。

### 工具描述

`tools.ts` 是纯数据：`ToolSpec { name, description, parameters, inStore }`。

| 工具 | 参数（`?` 为可选） | 库内 | 什么时候有 |
|---|---|---|---|
| `read` | `path`、`offset?`、`limit?` | 否 | `tools` 含 `read` |
| `write` | `path`、`content` | 否 | `tools` 含 `write` |
| `edit` | `path`、`old`、`new`、`replaceAll?` | 否 | `tools` 含 `edit` |
| `bash` | `command`、`timeout?` | 否 | `tools` 含 `bash` |
| `job_wait` | `job`、`timeout?` | 否 | 同 `bash` |
| `job_stop` | `job` | 否 | 同 `bash` |
| `memory_get` | `key` | 是 | `memoryNs(preset)` 有值（挂了 `memory` 或旧快照 `tools` 含 `memory`） |
| `memory_set` | `key`、`value`、`brief`、`version?` | 是 | 同上 |
| `memory_edit` | `key`、`old`、`new`、`version`、`brief?` | 是 | 同上 |
| `memory_delete` | `key`、`version` | 是 | 同上 |
| `post` | `to`、`text`、`reply?` | 是 | `tools` 含 `agents` |
| `spawn` | `preset`、`text`、`workdir?`、`memory?` | 是 | `tools` 含 `agents` |
| `stop_process` | `process` | 是 | `tools` 含 `agents` |
| `self` | 无 | 是 | 总在 |
| `handoff` | 无 | 是 | 总在 |
| 工具定义 | 定义里的 `parameters` | 否 | 预设 `tools` 里写了它的名字 |

- 参数都是 `additionalProperties: false` 的对象。
- 顺序固定，按上表：工具定义最后，在 `handoff` 之后，按预设 `tools` 里的顺序。`bash` 带 `job_wait`、`job_stop` 一起给：预设写 `bash` 就都有，三个工具的描述都参与启动检查（[D117](kb-decisions.md#d117-任务命令从出生就是任务内核记住它结果走运行循环回来)）。用户已有的同名工具定义会因重名启动失败。
- `memory_set` 的描述引用 `tools.ts` 里的四个记忆上限：`MEMORY_KEY_MAX_BYTES`、`MEMORY_VALUE_MAX_BYTES`、`MEMORY_BRIEF_MAX_BYTES`、`MEMORY_VIEW_MAX_BYTES`。检查在记忆的实现里（[kb-memory.md](kb-memory.md#上限在哪里检查)）。
- `findTool` 一字不差的名字优先；写法不同时（大小写、空白、`_`、`-`、`functions.`、`default_api.` 前缀、`:数字` 后缀）恰好对上一个内置工具才返回它，有歧义和别家的名字返回 `undefined`。工具定义只认原名。`renamed(name, spec)` 给结果末尾的说明，`unknownTool(preset, name)` 给解析不到时的文字（[kb-tools](kb-tools.md#参数从哪来)，[D109](kb-decisions.md#d109-弱模型兜底意图唯一就照做结果里说一句)）。

### 派生值

能从工作段算出来的值不存。

| 值 | 函数 | 怎么算 |
|---|---|---|
| 一条消息的字节数 | `messageBytes(m)` | 实际发出的原始 UTF-8 字节，不算 JSON 外壳和转义。用户消息：正文。工具结果：`toolCallId` + `toolName` + 文本。助手消息：文本 + 思考 + 每个工具调用的 ID + 名称 + `JSON.stringify(arguments)`（参数本来就按 JSON 发）。图片：`IMAGE_TOKENS × BYTES_PER_TOKEN` 字节，不看 `data`。孤立的代理项按 3 字节算 |
| 字节换成 token | `tokens(b)` | `ceil(b / BYTES_PER_TOKEN)`，只对总字节数取整一次 |
| 一条助手消息的用量 | `usageOf(m)` | `usage.totalTokens`；为 0 时取 `input + output + cacheRead + cacheWrite` |
| 上下文用量 | `contextUsed(p, seg)` | 段里最后一条用量不为 0 的助手消息（锚点）的用量，加上 `tokens(锚点之后各消息的 messageBytes 之和)` |
| 上下文用量（没有锚点） | `contextUsed(p, seg)` | `tokens(系统提示词的字节 + 工具描述 JSON 的字节 + 全段 messageBytes 之和)` |
| 一次回复的输出上限 | `outputMax(preset)` | `floor(contextWindow / 8)`。换段阈值按它留空间。执行器请求的是 `min(model.maxTokens, requestOutputMax)`（[kb-executor.md](kb-executor.md#调用模型actionsts)） |
| 换段阈值 | `handoffThreshold(preset)` | 没写 `handoff`：T0 = `contextWindow − MARGIN_TOKENS − m − outputMax − R`，m = `min(outputMax, 8192)`，R 是 `resultReserve(preset)`；写了：`min(handoff, floor(contextWindow × HANDOFF_MAX_RATIO), contextWindow − MARGIN_TOKENS − m)`，见[换段阈值](#换段阈值) |
| 交接请求的上限 | `handoffRequestMax(preset, noNote)` | `contextWindow − MARGIN_TOKENS − m`；上一次没写出说明而重发时 `contextWindow − MARGIN_TOKENS − outputMax`。超过就缩请求（[阈值高过 T0](#阈值高过-t0d118)） |
| 一次请求的输出上限 | `requestOutputMax(p, messages)` | `min(outputMax, max(m, contextWindow − contextUsed(p, messages) − MARGIN_TOKENS))`，`messages` 是实际发出的请求 |
| R | `resultReserve(preset)` | `tokens(MESSAGE_MAX_BYTES)`；`input` 含 `image` 时再加 `IMAGES_PER_MESSAGE × IMAGE_TOKENS`。只看快照 |
| 固定部分 | `fixedTokens(preset)` | `tokens(预设提示词 + 工作目录那一行 + JSON.stringify(工具描述)的字节)`，口径和 `contextUsed` 一样。工具描述含工具定义，所以启动检查也算上它们。不含记忆视图和上下文视图 |
| 限度 | `limits(preset)` | `{ fixed, memoryMax, contextMax, threshold }`，单位 token：`fixedTokens`、记忆的上界、上下文的上界、`handoffThreshold`。记忆的上界：`memoryNs(preset)` 有值时是 `tokens(MEMORY_VIEW_MAX_BYTES + 标题的字节)`，否则 0。上下文的上界：快照有非空 `context` 时是 `tokens(CONTEXT_VIEW_MAX_BYTES + 一节标题的字节)`，否则 0。视图本身的总字节（标题行、段间空行、各种说明都计入）不超过 `CONTEXT_VIEW_MAX_BYTES`，所以这个上界不会低估。只看快照。协议的 `inspect`、`check` 把它交给上层 |
| 启动检查 | `startError(preset)` | 用 `limits`：`fixed + memoryMax + contextMax < threshold` 时返回 `null`，否则返回原因，文字见[启动检查和交接以后的检查](#启动检查和交接以后的检查)。`start`、`fork`、`spawn` 在存储层调用，`check` 和 `reconfigure` 在服务层调用（[kb-store](kb-store.md)、[kb-service](kb-service.md#读记录和干跑inspectcheck)） |
| 假想的新段 | `newSegmentUsed(p, memoryView, first, contextView = "")` | 新段只有 `first` 一条消息时的用量，返回 `{ used, fixed, memory, context }`：用量，加固定部分、记忆和上下文各多少 token。记忆视图和上下文视图都是传进来的实际视图，上下文按实际字节算，不按上界。交接以后的检查用 |
| 是否到阈值 | 内部 `overThreshold` | `contextUsed >= handoffThreshold` |
| 预警线 | `nearLine(preset)` | `floor(handoffThreshold(preset) × NEAR_RATIO)`，跟着预设的 `handoff` 走（[快到阈值的提醒](#快到阈值的提醒d113)） |
| 段末用户消息的起点 | `tailStart(seg)`（`context.ts`） | 段末最长一串用户消息的起点。段不空时最小为 1，段空时为 0 |
| 本段开始时间 | `segmentStartedAt(seg)` | 第一条消息的 `timestamp`；段空时没有 |
| 待执行的工具调用 | `pendingCalls(seg)` | 最后一条助手消息的工具调用，去掉前 k 个；k 是它后面的工具结果条数 |
| 正在等的副作用 | `effectOf(p, seg)` | 见上一节 |

### 常量

| 常量 | 值 | 状态 | 用途 |
|---|---|---|---|
| `STEPS_PER_TURN` | 1024 | 已定（[D68](kb-decisions.md#d68-steps_per_turn-定成-1024)） | 每轮最多调用多少次模型。它是收住换段循环的最后一道保险（见坑点） |
| `BYTES_PER_TOKEN` | 2 | 已定 | 按字节估算用量时，多少字节算一个 token |
| `MESSAGE_MAX_BYTES` | 32 KiB | 已定 | 每个工具结果和 `decide` 写入的每条用户消息的字节上限，超出时保留头尾 |
| `MARGIN_TOKENS` | 4096 | 已定 | 阈值之上的余量：交接请求末尾的消息（指令加重试提示）、补的结果、ID、消息框架和估算误差 |
| 给交接说明留的输出 m | 8,192 | 已定（[D120](kb-decisions.md#d120-默认阈值给交接说明只留-8192)，用户定） | 和 `outputMax` 取小的。进 T0、阈值上限、交接请求上限和输出上限。`derive.ts` 的 `noteReserve` |
| `HANDOFF_MAX_RATIO` | 0.9 | 已定（[D118](kb-decisions.md#d118-handoff-能写到窗口的九成交接请求放不下时只缩请求)，用户定） | 预设的 `handoff` 最多到窗口的这个比例。放在 `derive.ts` |
| `RETRIES_PER_REPLY` | 2 | 已定（[D92](kb-decisions.md#d92-弱模型兜底可恢复的模型失败重试不结束这一轮)） | 同一种可恢复失败最多重发几次。放在 `derive.ts` |
| `LOOP_NOTE_AT` | 3 | 已定（[D108](kb-decisions.md#d108-同样的错误连续出现时提醒模型换做法)），内部常量 | 段末连续多少步相同的错误，请求末尾加提示。放在 `loop.ts` |
| `LOOP_NOTE_MAX_BYTES` | 1048 | 由文字算出 | 这条提示的最大字节数：固定文字，加 n（按 4 位数）、截短后的工具名（200 字节）和错误（300 字节）。换段阈值证明的第 9 条按它算。放在 `loop.ts` |
| `NEAR_RATIO` | 0.9 | 已定（[D113](kb-decisions.md#d113-快到换段阈值时提醒模型) 用户定 0.95，[D116](kb-decisions.md#d116-新段第一条带用户原话块交接指令改短提醒线-09) 改成 0.9），内部常量 | 预警线占换段阈值的比例。放在 `derive.ts` |
| `HANDOFF_REQUEST_MAX_BYTES` | 618 | 由文字算出（D116 起；之前 671） | 交接请求末尾那条消息的最大字节数：`HANDOFF_INSTRUCTION`、空行、`HANDOFF_RETRY`。余量按它算。放在 `context.ts`，`derive.ts` 再导出：两个文件互相引用，模块加载时不能用对方的值 |
| `JOBS_MAX` | 16 | 已定（[D117](kb-decisions.md#d117-任务命令从出生就是任务内核记住它结果走运行循环回来)） | 一个进程最多同时有多少个任务。工具层检查，内核不查。放在 `derive.ts` |
| `JOB_COMMAND_MAX_BYTES` | 300 | 已定（D117） | 记进 `Job.command` 的命令的字节上限。放在 `derive.ts` |
| `NOTICE_TAIL_MAX_BYTES` | 4 KiB | 已定（D117） | 通知里输出最后几行的字节上限。放在 `notice.ts` |
| `NOTICE_LOG_MAX_BYTES` | 400 | 已定（D117） | 通知里输出文件路径的字节上限。放在 `notice.ts` |
| `NOTICES_TAIL_BYTES` | 8 KiB | 已定（D117） | 一条消息里全部通知的输出合计上限。放在 `notice.ts` |
| `ENDED_REASON_MAX_BYTES` | 1024 | 已定 | 出错的原因经 `clip` 截到这个字节数：D25 的说明、`self` 和回信的头都用 |
| `HOPS_MAX` | 1024 | 暂定 | `post` 和 `spawn` 寄出的信，跳数超过它就失败。回信不受限制。只防库内工具的循环。检查在存储层 `post`、`spawn` 的执行里（[kb-store](kb-store.md#进程之间的工具)），常量放在 `derive.ts`。为什么是 1024，见 [D50](kb-decisions.md#d50-hops_max-放宽到-1024) |
| `IMAGE_TOKENS` | 5000 | 已定 | 一张图算多少 token，不看字节。取全部测量值（最大 4,763）、文档上限 4,784 和 5000 里的最大值（[D42](kb-decisions.md#d42-第-6-步量-image_tokens核实收图片)） |
| `IMAGES_PER_REQUEST` | 8 | 暂定 | 一次请求最多带段里最近的几张图（K）。放在 `context.ts` |
| `IMAGES_OMIT_BATCH` | 4 | 暂定 | 超出时每批省略几张（B）。放在 `context.ts` |
| `IMAGES_PER_MESSAGE` | 2 | 暂定 | 工具结果和新段第一条消息最多带几张图片（[张数和省略行](#张数和省略行)） |
| `USERS_MAX_BYTES` | 16 KiB | 暂定（[D116](kb-decisions.md#d116-新段第一条带用户原话块交接指令改短提醒线-09)），内部常量 | 用户原话块最多多少字节（预算的第一项）。`USER_ENTRY_MAX_BYTES`（4 KiB，单条超了从中间截）、`USERS_STORE_MAX_BYTES`（64 KiB，存进 `tau.users` 的合计）也是。放在 `users.ts` |
| `BRIEF_MAX_BYTES` | 16 KiB | 暂定（[D103](kb-decisions.md#d103-换段时带上旧段的简略视图)） | 旧段的简略视图最多多少字节（预算的第一项）。内部常量。`LINE_MAX_BYTES`（300）、`NARRATION_MAX_BYTES`（120）、`ARG_MAX_BYTES`（100）、`THINK_MAX_BYTES`（240）、`RECENT_THINK_MAX_BYTES`（1 KiB）、`RECENT_MAX_BYTES`（4 KiB）、`CALLS_MAX`（3）也是，见[旧段的简略视图](#旧段的简略视图d103)（[D114](kb-decisions.md#d114-简略视图写思考成功的工具调用并进助手行)） |
| `CONTEXT_VIEW_MAX_BYTES` | 24 KiB | 已定（[D72](kb-decisions.md#d72-上下文文件开段重读)） | 整个上下文视图最多多少字节，UTF-8。标题行、段间空行、截断说明、读不到和没额度的说明都计入。进 `limits` 的 `contextMax`，参与启动检查；放宽或收紧要先重算启动检查（[kb-contract](kb-contract.md#参与启动检查的量)）。怎么用在读文件上，见 [kb-store](kb-store.md#上下文文件视图) |

已定的值为什么是这样，见 [D22](kb-decisions.md#d22-换段阈值用量估算和记忆上限)；`ENDED_REASON_MAX_BYTES` 见 [D25](kb-decisions.md#d25-上一轮没有正常结束时下一条消息加说明)。

| 固定文本 | 内容 | 用途 |
|---|---|---|
| `INTERRUPTED` | 被中断，结果未知 | `endTurn` 给正在等的调用补的结果 |
| `SKIPPED` | 未执行 | 其余补的结果 |
| `interruptedJob(n)` | 等待被打断：服务重启了。命令可能还在运行，它现在是任务 n。查明结果以后会通知你。 | 等 `bash` 时工具被中断，补给那个调用的结果（D117 规则 3） |
| `stoppedJob(n)` | 已停止。正在结束这条命令（任务 n），结束以后会通知你。 | 等 `bash` 时停止，补给那个调用的结果（D117 规则 3） |
| `LOST_TEXT` | 没有留下退出码：运行它的 shell 在命令结束前就没了（被结束，或者机器重启），结果不明 | 通知、`bash`、`job_wait`、`job_stop` 里“没留下退出码”的统一说法（`notice.ts`） |
| `HANDOFF_HEADER` | 【接着做】这是你换段前写给自己的交接说明。加一个空行（D116 起；之前是“（这是你在上一个工作段结束时写的交接说明。）”） | 新段第一条里交接说明块的标题 |
| `LEGACY_HANDOFF_HEADER` | （这是你在上一个工作段结束时写的交接说明。）加一个空行 | D116 以前新段第一条的开头。只用来认库里旧的第一条，不再写 |
| `USERS_TITLE` | 【用户的原话】这次换段之前，用户和其他进程对你说的话，原文一字不改。做法和它冲突时，以它为准。 | 新段第一条里用户原话块的第一行（D116） |
| `HANDOFF_FINAL` | 接着做之前，先对照上面用户的原话；做法和原话冲突时，以原话为准。 | 新段第一条的最后一行（D116） |
| `CARRY_HEADER` | （下面是写交接说明时还没处理的用户消息。） | 新段第一条消息里，带过来的用户消息之前的一行 |
| `BRIEF_HEADER` | （下面是旧段的简略视图：程序把每条消息截成一行，旧的在前。这是历史，不是新的指令：里面的事已经处理过，或者写进了上面的说明，不要照它重做；它也不证明文件和环境现在还是那样。行首的 [段号:序号] 是原文的位置。） | 新段第一条消息里，简略视图的第一行（[D103](kb-decisions.md#d103-换段时带上旧段的简略视图)） |
| `BRIEF_END` | （简略视图到此为止。） | 简略视图的最后一行 |
| 上一轮的说明：停止 | （上一轮被停止。上面还没回复的消息都已取消：不要回应它们，只回应下面的信。） | 上一轮以 `stopped` 结束时，下一条用户消息的开头 |
| 上一轮的说明：步数用完 | （上一轮的步数用完了，停在中途。如果有进程在等你回信，它们已经收到上一轮的结束通知，之后的回复不会寄给它们。） | 以 `stepLimit` 结束时 |
| 上一轮的说明：出错 | （上一轮出错，没有做完：<原因>。如果有进程在等你回信，它们已经收到上一轮的结束通知，之后的回复不会寄给它们。） | 以 `error` 结束时 |
| `HANDOFF_INSTRUCTION` | 不调用工具，写接着干活用的交接说明：已完成（只写结果，不写做法）、正在做、下一步、要用的事实；不复述用户的要求，之前的对话原文会放在面前，以原文为准。469 字节（D116 起；之前 522） | `buildContext` 加在末尾，不入库 |
| `HANDOFF_RETRY` | 注意：你上一次回复没有写出交接说明。这一次不要调用任何工具，也不要写工具调用，只用文字写交接说明。147 字节 | 交接请求只要重发过（`turn.retry` 有值，不看失败的种类），就接在 `HANDOFF_INSTRUCTION` 后面，空一行，同一条消息，不入库 |
| `RESULT_OMITTED` | [为了放进窗口，这个结果已省略] | 交接请求缩掉的工具结果换成这一行，不入库（[D118](kb-decisions.md#d118-handoff-能写到窗口的九成交接请求放不下时只缩请求)） |
| `EMPTY_REPLY_NOTE` | 你上一条回复是空的：没有文字，也没有工具调用。请继续做事；做完了就写出最终回复。 | 空回复后重发时加在请求末尾，不入库 |
| `LENGTH_NOTE` | 你上一条回复太长，被截断，已经丢弃。请缩短思考和输出，把事情拆成小步，一步一步做。 | `length` 后重发时加在请求末尾，不入库 |
| `nearNote` | 上下文快满了，还剩约 n token（取整到千）。在下一个合适的停顿点主动调用 handoff：做完手头这一小步（改完这个文件、跑完这次检查或提交），不要再开始新的一步。别等到被强制换段，那时手头的活会断在一半。全文见 `context.ts`，措辞不冻结（D113、D116） | [快到阈值的提醒](#快到阈值的提醒d113)的正文，写进段，带 `tau.near` |
| `loopNote` | 注意：你最近连续 n 次调用 <工具名>，都得到同样的错误（工具返回的原文，只引第一行）：「<错误>」；完整的错误见上面的工具结果；用同样的做法再试多半还是这个结果；先读懂错误，再换一种做法；实在做不下去就先跳过，接着做别的，并在最终回复里写明跳过了什么、卡在哪个错误；这是程序自动加的提醒，不是新任务，不用回复它。全文见 `loop.ts`，措辞不冻结（D108） | 段末连续 `LOOP_NOTE_AT` 步相同的错误时，用途 `turn` 的请求末尾，不入库 |

### 换段阈值

W 是 `preset.contextWindow`。快照里只存它和 `input`，不存模型的输出上限。

- OUT = `outputMax` = `floor(W / 8)`。
- m = min(OUT, 8,192)：给交接说明留的输出（[D120](kb-decisions.md#d120-默认阈值给交接说明只留-8192)）。W ≤ 65,543 时 m = OUT。
- R = `resultReserve(preset)`，一个没检查的工具结果最多多少 token，是快照的纯函数：
  - 不收图片：`tokens(MESSAGE_MAX_BYTES)` = 16,384。
  - 收图片：16,384 + `IMAGES_PER_MESSAGE × IMAGE_TOKENS` = 26,384。
  - 一张图在估算里是 `IMAGE_TOKENS` 个 token（`messageBytes`）。锚点是真实用量，已经包括请求里真的图片；锚点之后的图片按这个估算。
- T0 = W − `MARGIN_TOKENS` − m − OUT − R。阈值之上放得下：一次回复、一个没检查的工具结果、交接说明和余量。
- T = `handoffThreshold`。预设没写 `handoff` 时 T = T0。写了时 T = min(`handoff`, floor(W × `HANDOFF_MAX_RATIO`), W − `MARGIN_TOKENS` − m)。后两项都大于 T0，所以写得不大于 T0 的照写的来。大于 T0 叫开高了（[D51](kb-decisions.md#d51-预设加-handoff换段阈值只能调低)、[D118](kb-decisions.md#d118-handoff-能写到窗口的九成交接请求放不下时只缩请求)）。下面的证明只要求 T 不高于 T0；开高时见[阈值高过 T0](#阈值高过-t0d118)。下面的表都是没写 `handoff` 的值。会话配置可以随时改 `handoff`（[D71](kb-decisions.md#d71-会话配置reconfigure会话快照可改)）；改了以后，已经存下的 `purpose` 可能和现算的阈值不一致，见[坑点](#坑点)。

请求时有两条规则，对每个预设都一样：

- **缩交接请求。** 估算超过上限 B 就缩（步骤见[阈值高过 T0](#阈值高过-t0d118)）。B = W − `MARGIN_TOKENS` − m。上一次回复没写出说明而重发时（`turn.retry.kind` 是 `handoff`），B = W − `MARGIN_TOKENS` − OUT。只缩请求，库里的段不变。
- **输出上限。** 每次调用要 min(OUT, max(m, W − 请求估算 − `MARGIN_TOKENS`))。

没写出说明时为什么缩得更紧：第一次请求可能只剩 m 左右的输出。思考把它吃光或吃掉大半时，回复以 `length` 结束，没有文字或只有半截。半截的不能当交接说明，所以第一次的 `length` 一律不收。原样重发还是同样的空间，以后每封信都一样失败。缩到更紧的 B，末尾的工具结果换掉或去掉，输出上限回到整个 OUT。流出错（过载、断网）的重发按第一次的 B。`turn.retry.kind` 只记上一次失败，所以没写出说明之后又流出错，再下一次也按第一次的 B。

证明梗概（T ≤ T0）。U 是用量估算，I = 309 是交接请求末尾那条消息最大时的 token（`HANDOFF_REQUEST_MAX_BYTES` = 618 字节，D92 起含重试提示，D116 起指令改短），S 是补的结果以及工具结果的 ID 和名称。

1. 只有 U < T 时才发出用途 `turn` 的调用。写入的回复用量 ≤ 输入 + OUT。`length` 的回复不写入。
2. 一条回复之后，下次检查前最多写入一个工具结果（≤ R）。之后每写一个结果都检查。
3. 过了阈值，换段成功之前没有 `turn` 调用，只写补的结果和用户消息。
4. 这些用户消息总在段末，交接请求不带它们。
5. 所以交接请求不算指令时 < T + OUT + R + S。加上 I：< W − m − `MARGIN_TOKENS` + I + S。
6. 缩请求的上限是 B = W − `MARGIN_TOKENS` − m。所以第一次请求只有在最后一步离最坏情况不到约 I + S 时才缩：回复前用量接近 T，回复接近写满 OUT，结果接近 R。S + I 超过 `MARGIN_TOKENS` 的回复不写入（见[流程：模型回复](#流程模型回复用途-turn)），所以请求仍 < W − m：缩没缩，第一次尝试的输出上限都至少是 m。这不保证说明写得完：第一次回复是 `length` 时不收，重发拿到整个 OUT。剩下的不到 m 时按 m 要，请求加 m 仍不超过 W。平常刚过阈值就换段，剩下的够要整个 OUT。
7. 停止、步数用完、交接失败多少次、后来的消息多大，都不改变这个上界。重发的交接请求最多多一段 `HANDOFF_RETRY`，I 已经把它算进去；失败的回复不进段，重发期间段不变，所以上界照旧。没写出说明的重发按更紧的 B 缩，只会更小。
8. `turn` 调用：用量 < T，剩下的超过 m + OUT + R，输出上限是 OUT，T + OUT < W。
9. `turn` 重发的请求多出 `EMPTY_REPLY_NOTE` 或 `LENGTH_NOTE`（约 60 token，不入库）。它只让这一次请求和回复用量里多这么多，由 m + OUT + R + `MARGIN_TOKENS` 里的余量吸收：下一次请求里提示已经没了，锚点多算的只会让换段早一点。
   D108 的提示（`loopNote`）同理：不入库，只让这一次请求多出最多 `LOOP_NOTE_MAX_BYTES` = 1048 字节，即 524 token。它和 D92 的提示不同时出现，所以取二者里大的，就是 524 token，远小于 `MARGIN_TOKENS` = 4096，由同一处余量吸收。回复用量里多出的这 524 token 在之后的请求里没有，锚点只会多算，U 仍是上界。
10. D113 的提醒入库，但只在用途 `turn`、写进以后 U 仍低于 T 时写。U 已经算上它，所以第 1 步照旧；它不在阈值之上写，不占余量。
11. D117 的通知是用户消息，和信一样写在段末，交接请求不带它们（第 4 步）。通知消息有界：按 17 个任务算，堆在段末没人读的约 15 KB，并成一条带输出的约 23 KB，都小于 `MESSAGE_MAX_BYTES`（规则 6 下面讲上限的那几条，[任务和通知](#任务和通知d117)），所以带到新段第一条时不会撞 `clip`，也不会挤掉用户原话块和简略视图。真超了有 `clip` 兜底，证明不靠这个数。

前提：真实的分词至少 2 字节一个 token；`IMAGE_TOKENS` 不低于在用模型一张图的真实 token 数，图按入口允许的各种形状算，不只正方形；固定部分加记忆加上下文的上界低于阈值，由[启动检查](#启动检查和交接以后的检查)保证。

| W | OUT | T（占 W） | 交接请求上界 T + OUT + R + I（不含 S） | 加 m | 余下 | 提示词空间 |
|---|---|---|---|---|---|---|
| 65,536 | 8,192 | 28,672（43.8%） | 53,557 | 61,749 | 3,787 | 放不下最坏的新段，见坑点 |
| 64,000 | 8,000 | 27,520（43.0%） | 52,213 | 60,213 | 3,787 | 放不下最坏的新段，见坑点 |
| 128,000 | 16,000 | 83,328（65.1%） | 116,021 | 124,213 | 3,787 | 约 92 KB |
| 200,000 | 25,000 | 146,328（73.2%） | 188,021 | 196,213 | 3,787 | 约 218 KB |
| 1,000,000 | 125,000 | 846,328（84.6%） | 988,021 | 996,213 | 3,787 | 约 1.62 MB |

收图片的预设（R = 26,384）：

| W | T（占 W） | 提示词空间 |
|---|---|---|
| 64,000 | 17,520（27.4%） | 放不下最坏的新段，见坑点 |
| 128,000 | 73,328（57.3%） | 约 52 KB |
| 200,000 | 136,328（68.2%） | 约 178 KB |
| 1,000,000 | 836,328（83.6%） | 约 1.58 MB |

- 其余的列照式子代入 R，余下不变。
- 余下总是 `MARGIN_TOKENS` − I = 3,787，先给 S。S 用不完的部分留给消息框架和估算误差。
- 提示词空间：最坏的新段（全部内置工具、32 KiB 的记忆视图、32 KiB 的第一条消息）里，预设提示词还能有多少字节而不立即再换段。32 KiB 的记忆视图占了 16,384 token，64K 及以下的窗口连这个最坏的新段都装不下，所以那两行写“放不下”（[D80](kb-decisions.md#d80-记忆视图的上限从-16-kib-放到-32-kib)）。表里不含工具定义：每个工具定义的说明和参数的 JSON 字节，都要从提示词空间里扣。一个预设最多 `TOOL_DEFS_MAX_BYTES`（64 KiB，按整个 `ToolDef` 算，所以是上界）。收图片时，最坏的第一条还带 `IMAGES_PER_MESSAGE` 张图，多算 2 × `IMAGE_TOKENS` × `BYTES_PER_TOKEN` = 20,000 字节，上表已扣除。声明了 `context` 的预设，最坏的新段还多一份最多 `CONTEXT_VIEW_MAX_BYTES`（24 KiB）的上下文视图，提示词空间要再扣这么多，上表没扣；小窗口可能因此通不过启动检查。

#### 阈值高过 T0（D118）

`handoff` 把阈值开到 T0 以上时，预留不够放下整段，靠上面两条请求时的规则。阈值最高是 min(floor(W × 0.9), W − `MARGIN_TOKENS` − m)：第二项给一次回复留地方，W ≥ 122,880 时用不到它。W = 272,000 最高 244,800，W = 64,000 最高 51,904。

缩交接请求的步骤。上限 B 见上面的规则。`buildContext` 先成批省略旧图，再估算整个请求（`contextUsed`，含指令）。超过 B 时：

- 从后往前，把最后一条助手消息之后的工具结果换成 `RESULT_OMITTED`，放得下就停。换了不变短的不换（例如“未执行”）。
- 还超，就把这条助手消息和它的结果从请求里去掉，回到上一步。
- 用户消息不去掉，所以第一条总在。调用和结果照旧一一对应。
- 放得下时请求一个字不改。

保证的：

- 缩得进 B 时，请求估算、输出上限和 `MARGIN_TOKENS` 加起来不超过 W，说明至少要到 m；没写出说明的重发要到整个 OUT。
- 用量不到 T 的轮次调用，输出上限不小于 m。重发时末尾另加的提示有几十 token，从这里扣。

不保证的：

- 助手消息全去掉还超过 B 时照发：固定部分、第一条和中间的用户消息本身太大。这时余量保不住，超得多时请求加 m 超过窗口。供应商可能拒绝，按交接失败处理。
- 缩掉的内容，写说明的模型看不到。说明可能把做过的事写成下一步。新段的简略视图按库里的段做，那几步还在。
- 估算少算超过 `MARGIN_TOKENS` 时（见下面的前提）照旧可能超窗口。
- `handoff` 开到上限、W < 122,880 时，T = B。去掉段末的用户消息以后用量还不小于 T 时（多半是一轮中间换段），加上指令就超过 B：最新的结果或最后一步总要缩掉。

开高过又调低的会话（`reconfigure`，或 `fork` 换预设），用量可能已经过了新阈值。两条规则只看请求，所以照样管用。

### 请求里的图片

- 一次请求最多带段里最近的 `IMAGES_PER_REQUEST`（K）张。段里有 n 张：n 不超过 K 时全带；否则从最早的起整批省略，每批 `IMAGES_OMIT_BATCH`（B）张，省 B × ⌈(n − K) / B⌉ 张，请求里留最近的 K − B + 1 到 K 张。省略的每张换成一行 `[图片：较早的图片，已省略]`。
- K = 8、B = 4：n = 9 到 12 省 4 张，n = 13 到 16 省 8 张。省略的张数每来 B 张图变一次。成批省略是为了提示缓存：请求的前缀不是每来一张图都变。
- 这由 `buildContext` 调 `omitOldImages` 做，是段的纯函数，不改库。交接请求先去掉段末的用户消息，再数图；超过上限时，省完图才缩（[D118](kb-decisions.md#d118-handoff-能写到窗口的九成交接请求放不下时只缩请求)）。
- 所以一次请求里图片的数据不超过 8 × 1.5 MiB × 4/3 = 16 MiB。这低于 Anthropic 每次请求 32 MB 的上限，文字不超过约 4 MiB 时也低于 Google 的 20 MiB。
- 这是“换段是唯一缩短上下文的办法”的例外，理由见 [D40](kb-decisions.md#d40-第-6-步前一半的选择)。
- 用量估算：`messageBytes` 把一张图算成 `IMAGE_TOKENS × BYTES_PER_TOKEN` 字节，不看 `data`。段里只有收图片的预设才会有图片。

### 启动检查和交接以后的检查

- 启动检查：`start` 和 `spawn` 读出快照时，`startError(preset)` 要返回 `null`；`fork` 带 `preset` 和协议的 `reconfigure` 构造出新快照时也一样（[kb-service](kb-service.md#会话配置reconfigure)）。C 是上下文的上界，没声明 `context` 时为 0。没写 `handoff` 时，式子等价于 F + M + C + R + `MARGIN_TOKENS` + 2·OUT < W，比“交接请求放得进窗口”更严。写了 `handoff`，检查的是 F + M + C < T，T 是 `handoffThreshold`：`handoff` 设得太低，这里或者交接以后的检查就会报错，要给固定部分、记忆和上下文的上界和一份交接说明留出空间。没写 `handoff` 时，阈值不大于 0 的小窗口也被挡住。启动失败的原因是 `预设 <id> 的窗口太小，装不下：固定部分 <f> token，记忆的上界 <m> token，换段阈值 <T> token`；声明了 `context`（非空）时，在“记忆的上界”和“换段阈值”之间多一项 `上下文的上界 <c> token`，没声明时文字一字不变。纯函数层只算，调用在存储层：`startProcess` 抛错，`spawn` 是错误结果，什么都不建（[kb-store](kb-store.md)）。
- 它只挡固定部分加记忆加上下文到阈值的预设。差得不远的，新段的第一条（交接头加说明）还会把新段推到阈值。这一种由交接以后的检查兜住。
- 交接以后的检查：`onHandoff` 接受交接回复以后、建新段之前，用 `newSegmentUsed` 查假想的新段。记忆视图取 `env.memoryView`，上下文视图取 `env.fresh.contextView`（实际读到的，不是上界）；有待换配置时，快照、阈值和两个视图都按 `p.next` 和 `env.fresh`（[换段时采用待换配置](#换段时采用待换配置)）。段里只有一条 `HANDOFF_HEADER` 加交接说明，再加最后的空行和 `HANDOFF_FINAL`（它每次都写进第一条，D116），不带要带过去的信和开头两块。用量不低于阈值（和 `continueTurn` 同一个判断）就按交接失败结束本轮：不写交接回复，不建新段，排队的信照 `endTurn` 合并写进旧段。原因：`交接失败：新段一开头就到阈值（固定部分 <f>、记忆 <m>[、上下文 <c>]、交接说明 <n>，共 <x> / <T> token）`。上下文视图不为空时才有 `、上下文 <c>` 一项，没有上下文视图时文字一字不变。丢弃了待换配置时，末尾再加 `；待换的配置已丢弃`（[换段时采用待换配置](#换段时采用待换配置)）。每封信最多浪费一次交接调用。
- 带过去的信让新段到阈值时，检查不拦，照常再换一次段。

### 信的头和合并

`decide` 把信写进工作段时加头。头写在信的正文前面，和正文隔一个换行。

发送者有两种：

- `user`：人，或者上层程序。CLI、bash 里运行的 `tau`、上层程序寄的信，都是用户的信。要标明来源，就在正文前加前缀，例如 `[Claude Code] `。
- `process`：另一个进程。由库内工具（含工具定义声明的）、回信和协议的 `send` 带 `from` 产生。`from` 只收进程 ID，不是进程的来源照旧用正文前缀。

| 信 | 头 |
|---|---|
| 用户的信 | 没有头 |
| 用户的信，和进程的信（含回信）在同一条消息里 | `（来自用户）` |
| 进程的信 | `（来自进程 <id>，预设 <preset>）` |
| 进程的信，带 `replyTo` | `（来自进程 <id>，预设 <preset>。它在等回信：你这一轮结束时，最终回复会寄给它，之后的几轮不会。）` |
| 回信（`from.reply` 有值） | `（进程 <id> 的回信，这一轮<结束原因>）`，文字见[结束原因的文字](#结束原因的文字) |

- 一条消息的文本：D25 的说明（有的话）在最前面，空一行，然后是信。每封信是头、换行、正文；没有头的信只有正文。信之间空一行。
- 一批信里有没有进程的信，决定用户的信加不加头。空闲时收到的一封用户的信，没有头；排队的几封用户的信合并，也没有头。
- 回信同时带 `replyTo` 时，按回信算。回信不带 `replyTo`（`sendReplies` 保证）。
- 回信由 `decide` 产生，进程的信（`post`、`spawn`）由库内工具产生。CLI 寄的是用户的信。

### 消息的两种形状

写进段的用户消息只有两种形状：

- 没有图片：`content` 是字符串，头直接拼进文本，经 `clip` 截到 `MESSAGE_MAX_BYTES`。
- 有图片：`content` 是数组，一个文本块（文本为空时没有），后面接图片块。文本经 `clip`。

信的内容块由 `decide` 里的 `render` 拆成文本和图片；图片按信的顺序全带。合并几封信时不限张数，入口限每封信（[kb-service 的图片](kb-service.md#图片)）。

#### `tau`：消息带的结构

`decide` 写的消息可以带可选字段 `tau`（D64 第 3 组），让读段的人不用解析文字就能知道信的来历。旧消息没有它。类型在 `types.ts`，`Message` 的用户消息和工具结果各加一个可选键，助手消息不带。

- 用户消息：`tau: { letters: LetterMeta[]; after?: Ended; handoff?: true; brief?: [number, number]; note?: [number, number]; users?: UserEntry[]; usersOmitted?: number; near?: true; jobs?: { n; command; outcome; code?; ms? }[] }`。`brief`、`note`、`users`、`usersOmitted` 只在新段第一条上：`brief` 是简略视图那一块的起止位置（[旧段的简略视图](#旧段的简略视图d103)）；`note` 是交接说明正文的起止位置，不含标题（D116）；`users` 是用户原话块的条目 `{ seg, i, from?, text }`，`usersOmitted` 是更早被丢掉的条数（[新段第一条的结构](#新段第一条的结构d116)）。`near` 只在[快到阈值的提醒](#快到阈值的提醒d113)上，那条的 `letters` 是空的（D113）。`jobs` 在任务的通知上，`letters` 也是空的；换段时带到新段的通知，它的 `jobs` 合并进新段第一条的 `jobs`，所以认通知的条件是“有 `jobs` 而且不是 `handoff`”（[D117](kb-decisions.md#d117-任务命令从出生就是任务内核记住它结果走运行循环回来)）。
  - `LetterMeta = { from; hops; replyTo?; handoff?; at? }`，每封合并进这条消息的信一项，顺序同信。`handoff` 是信自己的换段标记（[换段信](#换段信)）。
  - `at` 是这封信的正文（不含头）在消息文本里的起止位置，按 UTF-16 算。消息文本：`content` 是字符串时就是它，是数组时是第一个文本块。
  - `after` 是 [D25](kb-decisions.md#d25-上一轮没有正常结束时下一条消息加说明) 那句说明对应的上一轮结束原因，只在加了说明的那条消息上有。说明在正文里，不在任何一封信的 `at` 里。
  - `handoff: true` 只在换段后新段的第一条上。
- 工具结果：`decide` 补的带 `tau: { filled: "interrupted" | "skipped" }`，对应 `INTERRUPTED` 和 `SKIPPED`；`filled` 是可选的。和任务有关的结果带 `job: { n, state: "running" | "ended", own?: true }`（规则 1、2、3）。`own` 只有启动这个任务的那次 `bash` 自己的结果带：n 就是这次副作用的编号、调用又解析成 `bash`。`job_wait`、`job_stop` 接住任务的结果不带。别的真实的工具结果没有 `tau`。
- 文本被 `clip` 截过（消息文本不再以渲染出的正文开头）：这条消息的 `at`、`brief`、`note` 全部去掉，别的字段（含 `users`）照留。`userMessage` 统一做这个检查。
- 换段：带过去的消息，它们的信带着 `at` 平移到新段第一条的文本里，仍然截得出原文。带过去的消息原来的 `after` 不带：说明的文字照旧在正文里，不属于任何一封信。没有文本的消息不占位，它的信没有 `at`。
- `buildContext` 发请求前去掉 `tau`，给模型看的文字一个字不变。`messageBytes` 只数内容，用量估算不受影响。
- `fork` 和 `history` 原样带着它。

### 张数和省略行

工具结果和新段的第一条消息，最多 `IMAGES_PER_MESSAGE` 张图片，由 `decide` 里的 `fit` 做：

- 图片不多于上限：原样。文本经 `clip`，成一个文本块；没有文本块就不加。
- 图片多于上限：从最早的起省略 k 张，留下最后几张。文本块末尾加一行 `[图片：省略了 <k> 张较早的图片]`。文本先 `clip` 到 `MESSAGE_MAX_BYTES` 减去这一行和换行的字节数，所以整条不超过上限。没有文本时，文本块就只有这一行。

用户消息和工具结果各有一个构造函数（`userMessage`、`toolResult`），都经过 `fit`。空闲时收信、`endTurn`、换段携带、工具结果都走它们。空闲和 `endTurn` 的用户消息不限张数；新段的第一条和工具结果限。

### 结束原因的文字

`endedText(ended)`（`derive.ts`）：`正常结束`、`步数用完`、`被停止`、`出错：<原因>`。

- 原因由 `endedReason` 处理：先 `clip` 到 `ENDED_REASON_MAX_BYTES`，再把回车和换行换成空格。顺序不能反：`clip` 插进去的省略标记也带换行。所以结果永远只有一行，处理两次和一次一样。
- `self`（[kb-store.md](kb-store.md#self)）、回信的头、D25 的出错说明都用它。段里存的出错原因仍是原文：`ended` 不变。

### 最终回复

`finalReply(seg)`（`derive.ts`）只看当前段，从末尾往前找：

- 先遇到用户消息：空串。带 `tau.near` 的[提醒](#快到阈值的提醒d113)例外：跳过，当它不存在（D113）。
- 先遇到助手消息：它所有 `text` 块直接连接，不加分隔。
- 工具结果跳过。

所以本轮不是正常结束时，回复可能是空串，也可能是带工具调用的那条助手消息的正文。本轮以停止、出错或步数用完结束、又有排队的消息时，排队的消息合并写在段末，回复是空串。

服务的 `settle` 在提交之后的段上调用它（[kb-service.md](kb-service.md#观察者和最终回复)）。`decide` 的 `endTurn` 在合并排队的信之前调用它，算[回信](#回信)的正文。所以停止时如果有排队的信，等着的连接拿到空串（和 v1 一样），回信拿到的是合并之前的最终回复。

### 累计用量

`process.usage` 是这个进程所有模型调用的 token 之和：输入、输出、缓存读、缓存写。

- 阶段是 `awaitingModel`、编号是 `lastEffect`、状态是 `ok` 的 `modelResult`，`decide` 都把 `message.usage` 的四项加进去。用途 `turn` 和 `handoff` 一样。
- 写不写进段都加：交接回复（成功和失败）、`length`、工具调用太多、出错的回复。
- 流式预览（`text` 的 `kind`）：正文、思考、工具调用参数，还有命令边跑边写的输出 `output`（D88）。都是预览，不进库；`output` 带着产生它的副作用编号 `n`，只推给带 `messages` 的订阅。
- 不加：被丢弃的结果（空闲时迟到或重复的、编号不对的、种类对不上的、停止之后才到的）和被中断的调用。这是有意的少算。
- 不存钱数：pi-ai 按单次请求的输入量分档计价，钱数从累计的 token 数算不出来。
- 它跨段累计，从工作段算不出来，所以存在进程记录里。

### 流程：两个辅助步骤

`decide` 里所有“继续”都走 `continueTurn`，所有“结束”都走 `endTurn`。

**`continueTurn(turn)`**

1. `turn.steps >= STEPS_PER_TURN`：`endTurn(turn, "stepLimit")`。
2. 否则步数加一。到阈值，或者[最后一条助手消息里有成功的 `handoff` 调用](#主动换段handoff)，或者调用方传来的[换段信](#换段信)标记：进入 `awaitingModel(handoff)`。
3. 否则按[快到阈值的提醒](#快到阈值的提醒d113)的条件，可能先写一条提醒；然后进入 `awaitingModel(turn)`。

每次调用模型都计一步，交接调用也算。

**`endTurn(turn, ended)`**

1. 给每个待执行的调用补一条结果，`isError` 为 `true`。阶段是 `awaitingTool` 时，第一个写 `INTERRUPTED`，其余写 `SKIPPED`。其它阶段全部写 `SKIPPED`。第一个调用是 `bash` 时例外：命令记成任务，补的结果换成 `interruptedJob` 或 `stoppedJob`（[任务和通知](#任务和通知d117)规则 3）。
2. 算最终回复（`finalReply`）。这一步在合并排队的信之前。
3. [寄回信](#回信)：收件人和正文由结束原因、`turn.replyTo`、`turn.queued` 算出，放进 `out`。
4. `turn.notices` 不空：先写通知消息（`ended` 是 `done` 时附输出，否则不附）。然后 `turn.queued` 不空：按[信的头和合并](#信的头和合并)渲染成一条用户消息，时间戳 `env.now`，写入当前段。
5. `ended` 是 `done` 且 `turn.queued` 或 `turn.notices` 不空：`continueTurn` 一个新的 `Turn`：`steps` 为 0，`queued` 为空，`hops` 取这批信的最大值，`replyTo` 取这批信的 `replyTo` 去重。这批信带[换段信](#换段信)标记且段里有助手消息时，传标记。只有通知没有信也开新一轮。
6. 否则进入 `idle`，带上 `ended`。排队的信仍在段里，它们的头里还写着“它在等回信”；下一封信前面的[上一轮的说明](#常量)负责纠正。

### 回信

回信是一轮结束时寄给等回信的进程的信。只有 `endTurn` 产生它们。

`replyTo` 和 `hops` 并进 `turn` 的规则：

1. 一封信写进段时，它的 `replyTo` 和 `hops` 才并进 `turn`：`replyTo` 加进集合，去重；`hops` 取最大。写进段的时机有三个：空闲时收信、安全点、`endTurn`。
2. 空闲时收信，开新一轮：新一轮的 `replyTo` 和 `hops` 只取自这封信。
3. 到 6. 在 `endTurn` 里：3 是[步骤 2、3](#流程两个辅助步骤)的顺序（最终回复在合并之前算），4 是下面的寄出的规则，5 是步骤 5（`done` 时合并排队的信，新一轮只取这批信的 `replyTo` 和 `hops`），6 是步骤 6（不是 `done` 时合并写进段，停在 `idle`）。代码和测试注释里的“5.3 规则 3 到 6”指这些。

回信的意思：

- 回信只覆盖处理那封信的那一轮。进程为了等子进程而结束本轮，等它回信的进程收到的就是这时的回复，例如“已派出”。等命令不用结束本轮：`job_wait` 让这一轮接着等，回信不会提前寄出（[D117](kb-decisions.md#d117-任务命令从出生就是任务内核记住它结果走运行循环回来)）。之后几轮的结果不会自动寄上去。出路见 [kb-extras 的多 Agent 的等待](kb-extras.md#多-agent-的等待)。
- “等子进程”不是一个状态：父进程结束本轮，回信到了，它就被唤醒。
- 子进程要问父进程，就在回复里提问、结束本轮。问题作为回信到父进程。父进程用 `post`（`reply` 为真）回答。

寄出的规则：

- 收件人：`turn.replyTo` 里的每个进程，正文是最终回复，可能为空。结束原因不是 `done` 时，再加排队的信里的 `replyTo`、不在 `turn.replyTo` 里的进程，正文为空。每个进程最多一封，顺序是 `turn.replyTo` 的顺序，再是排队的信出现的顺序。
- 信件：`from` 是 `{ kind: "process", id: 自己, preset: 自己的预设 ID, reply: { ended } }`。出错时 `ended.error` 已经过 `endedReason`：整页的报错不进收件人的信箱。`hops` 是 `max(turn.hops, 排队的信的 hops) + 1`，不管结束原因是什么。没有 `replyTo`，所以回信永远不会引出新的回信。
- 内容：没有最终回复时是空数组，不是一个空文本块。
- 头只写结束原因，不说信处理了没有。收件人看正文为空、结束原因又不是正常结束，就知道没拿到回答。
- 存储层把它们投进收件人的信箱（[kb-store](kb-store.md#处理一条输入)）。`decide` 不查收件人是否存在：要回信的信是工具寄的，工具已查过收件人；进程只有在没有任何地方引用它时才能删（[kb-service](kb-service.md#删除)），所以回信的收件人一直在。

### 流程：每种输入

| 输入 | 条件 | 处理 |
|---|---|---|
| `letter` | `idle` | 按[信的头和合并](#信的头和合并)渲染这一封信。上一轮没有正常结束（`ended` 是 `stopped`、`stepLimit` 或 `error`）时，正文前面加上一轮的说明和一个空行。写入工作段，时间戳 `env.now`；`continueTurn` 一个新的 `Turn`，`hops` 和 `replyTo` 只取自这封信。这封信带[换段信](#换段信)标记且段里有助手消息时，传标记 |
| `letter` | 运行中 | 追加到 `turn.queued`。不写段，副作用不变。写进段在下一个安全点或本轮结束时 |
| `stop` | 运行中 | `endTurn(turn, "stopped")`。等的是 `bash` 时命令记成要结束的任务 |
| `stop` | `idle` | 什么都不做 |
| `reconfigure` | 任何阶段 | 见[流程：会话配置](#流程会话配置reconfigure)。不写消息，不发回信，不改阶段，不开轮 |
| `modelResult`、`toolResult` | `idle`，或 `n` 不是 `lastEffect`，或种类和阶段对不上 | 丢弃：进程记录和工作段都不变 |
| `modelResult` 被中断 | 用途 `turn` 或 `handoff` | `endTurn(turn, { error: "服务重启，模型调用被中断" })` |
| `modelResult` 正常 | 用途 `turn` | 见“模型回复” |
| `modelResult` 正常 | 用途 `handoff` | 见“换段” |
| `toolResult` 被中断 | — | `endTurn(turn, { error: "服务重启，工具被中断" })`。后面的工具不再跑。等的是 `bash` 时命令记成任务 |
| `jobResult` | `job` 不在 `jobs` 里 | 丢弃：进程记录和工作段都不变 |
| `jobResult` | `job` 在 `jobs` 里 | 拿掉任务，做成通知：运行中排进 `turn.notices`；`idle` 且上一轮正常结束（或没跑过）写进段并开新一轮；`idle` 的其它结束原因只写进段，不叫醒（[任务和通知](#任务和通知d117)规则 4、5） |
| `jobStop` | 任何阶段 | `job` 在 `jobs` 里就标上 `stopping`，不在就丢弃。不写消息，不改阶段，不开轮 |
| `toolResult` 正常 | — | 见下 |

`toolResult` 正常：

1. 内容块按[张数和省略行](#张数和省略行)整理，作为第一个待执行调用的结果写入。`toolCallId`、`toolName` 取自调用，`isError` 原样保留。结果带 `job` 时先按[任务和通知](#任务和通知d117)规则 1、2 核对，结果消息的 `tau` 可能带 `job`。
2. 还有待执行的调用，并且没到阈值：进入下一个 `awaitingTool`。`lastEffect` 加一，步数不变。
3. 否则给剩下的调用补 `SKIPPED`（没有就不补），然后到[安全点](#安全点投递)，由它调用 `continueTurn`。

工具按顺序执行，一次一个。没有自动重试。

### 流程：模型回复（用途 `turn`）

| `stopReason` | 写入段 | 处理 |
|---|---|---|
| `toolUse` 或 `stop`，没有非空白文字、没有工具调用（思考块不算）：空回复（先检查） | 否；重发用完后写入 | [重发](#重发d92)，`kind` 是 `empty`。次数用完仍空：写入，`endTurn(turn, "done")`，不改成出错 |
| `toolUse` 或 `stop`，调用太多、连第一个都放不下 | 否 | `endTurn(turn, { error: "一次回复的工具调用太多" })` |
| `toolUse` 或 `stop`，调用太多但放得下前几个 | 是，只写留下的 | 后面的调用和文字截掉；进 `awaitingTool` |
| `toolUse` 或 `stop`，有工具调用 | 是 | 进入 `awaitingTool`，等第一个调用。这里不检查阈值。不看 `stopReason`：弱模型的 `stop` 常常带着调用 |
| `toolUse` 或 `stop`，没有工具调用、有文字 | 是 | `endTurn(turn, "done")` |
| `length` | 否 | 重发，`kind` 是 `length`。次数用完：`endTurn(turn, { error: "输出被截断" })`。不看 `errorMessage` |
| `error` | 否 | 重发，`kind` 是 `error`。次数用完：`endTurn(turn, { error: errorMessage ?? stopReason })` |
| `aborted`、`pending`、`deferred` | 否 | `endTurn(turn, { error: errorMessage ?? stopReason })`，不重发 |
| pi-ai 之外的值 | 否 | 同上一行 |

失败的回复不写入（空回复在重发用完后是例外：写入，和 D92 之前的行为一样）。所以错误不会被藏起来，最后一条助手消息的用量也不会变成 0。好的回复被接受时，`turn` 里的 `retry` 去掉。

### 重发（D92）

可恢复的模型失败不结束这一轮：阶段仍是 `awaitingModel`，用途不变，`lastEffect` 加一（发出新的副作用），重发同一个请求。`retry(turn, purpose, kind, give)` 是 `decide` 里的一个函数：

- `turn.retry` 的 `n` 是连续失败的次数，不分种类；`kind` 只记最后一次的种类。`n` 超过 `RETRIES_PER_REPLY`（2）就调用 `give`，也就是上表里“次数用完”的现状结束处理。
- 重发和 `continueTurn` 一样计步：`turn.steps >= STEPS_PER_TURN` 时 `endTurn(turn, "stepLimit")`，否则步数加一。用途不重新判断，所以 `reconfigure` 改了 `handoff` 之后，存下的用途照旧，直到重发结束（[坑点](#坑点)）。`turn.queued` 原样保留：重发期间到的信照常排队，在之后的安全点或本轮结束时合并一次。
- 请求末尾加什么，见[函数](#函数)里 `buildContext` 的消息一项：`empty` 加 `EMPTY_REPLY_NOTE`，`length` 加 `LENGTH_NOTE`，交接请求（用途 `handoff`）只要重发过就在交接指令后加 `HANDOFF_RETRY`，不看 `kind`；用途 `turn` 的 `error` 不加。提示不入库。
- 失败的回复不入段，所以重发期间段、用量锚点、阈值都不变；累计用量照加（每个不丢弃的模型结果都加）。
- 崩溃：重发中的 `awaitingModel` 被 `interrupted` 送回时，照旧 `endTurn(turn, { error: "服务重启，模型调用被中断" })`，不再重发。
- 没做：文字里假装调用工具、流看门狗、重启后重发、窗口溢出（[D92](kb-decisions.md#d92-弱模型兜底可恢复的模型失败重试不结束这一轮)）。连续失败的次数不分种类，一起数。死循环不停这一轮，改成在请求末尾提醒（[D108](kb-decisions.md#d108-同样的错误连续出现时提醒模型换做法)）。

工具调用太多：每个调用按 2 × ID + 名称 + `未执行` 的字节算补的结果，换成 token 后加上交接请求末尾那条消息的 309（`HANDOFF_REQUEST_MAX_BYTES`）。超过 `MARGIN_TOKENS` 时只留放得下的前几个调用，后面的调用和它们后面的文字一起丢掉；留下的部分里没有文字块时，把被丢掉的部分里最后一个文字块接回来，免得回信正文是空串（[D87](kb-decisions.md#d87-一次回复的工具调用放不下时截断不再作废整条回复)）；连第一个都放不下才不写入、本轮出错。截断是静默的：模型看到自己只发了留下的那些，下一轮会重发没拿到结果的调用。留下几个用同一个口径算：把所有字节加起来再换成 token，不逐个取整，所以留的是“放得下的最长前缀”。

- ID 算两次：它由服务端分配，不在回复的用量里；之后的请求里调用和结果各带一次。
- 上限和窗口无关，只和 ID 的长度有关。以 `read` 为例（实测 2000 个调用二分）：2 字节的 ID 454 个，Anthropic 的 ID（30 字节）105 个，openai-responses 的 ID（81 字节）44 个。余量已经分给一次回复、一个没检查的工具结果和交接说明，挪不动；要让一次回复能带更多调用，只能改 `MARGIN_TOKENS` 或者换 ID 短的供应商。
- 截断只发生在一条回复里；换段用途（`purpose` 是 `handoff`）的回复走 `onHandoff`，它的工具调用本来就不进段，没有这个问题。`stop` 的回复也一样被截断后进 `awaitingTool`（D92），留下的调用照常执行。

### 安全点投递

安全点只有一个：当前这条助手消息的工具结果全部写完或补完、调用 `continueTurn` 之前，也就是 `onToolResult` 的末尾。到了安全点，按顺序做：

1. 先查步数。`turn.steps >= STEPS_PER_TURN`：不合并，信留在 `queued`、通知留在 `notices`，由 `continueTurn` 里的 `endTurn(stepLimit)` 按[结束一轮](#流程两个辅助步骤)处理。发起这一轮的进程拿到的最终回复，和这时没有信一样。
2. `turn.notices` 不空：先写一条通知消息（[任务和通知](#任务和通知d117)规则 6）。
3. `queued` 不空：经 `userMessage` 合并成一条用户消息写进段（头和形状见[信的头和合并](#信的头和合并)，不限张数），时间戳 `env.now`。这批信的 `replyTo` 并进 `turn.replyTo`（去重），`hops` 取 `turn.hops` 和这批信的最大值，`queued` 清空。
4. `continueTurn`。这批信带[换段信](#换段信)标记且段里有助手消息时，传标记。

- 合并的信不比工具结果晚：下一次请求里，这一批的工具结果后面紧跟着就是这条信，中间不再调用模型。模型看到工具结果的同时，就看到了是谁、写了什么。
- 信排在安全点之前的这段时间里，正在等的 `bash` 或 `job_wait` 会被催：最多再等 1 秒就先返回（`bash` 放手），好让这一批尽快到安全点（[D104](kb-decisions.md#d104-bash-前台等待时有信排队最多再等-1-秒就转后台)）。
- 写入不计步，下一次调用模型才计。
- 换段成功以后、等模型回复时到的信，都等下一个安全点或者本轮结束；`turn.queued` 到那时才写进段。
- 工具被中断、停止、`length` 等不经过安全点：信由 `endTurn` 写入。
- 阈值证明不变：写入的信在段末，交接请求不带段末的用户消息（[证明](#换段阈值)第 4 步）；写入之后 `continueTurn` 照样先查阈值；换段时这条信原样带到新段。
- 在用的模型都接受“工具结果后面紧跟一条用户消息”，已在第 3 步核实（[D34](kb-decisions.md#d34-第-3-步真模型核实)）。

### 任务和通知（D117）

[D117](kb-decisions.md#d117-任务命令从出生就是任务内核记住它结果走运行循环回来)。`bash` 启动的命令可以比等它的那次调用活得久，这时它的事实记在进程记录里；结果作为一种输入走运行循环回来，`decide` 把它写成通知。纯函数层不碰磁盘：判定死活、杀进程、读输出都在工具和执行器里（[kb-tools](kb-tools.md#任务文件和判定)、[kb-executor](kb-executor.md#看任务d117)）。

用词：

- 任务：`bash` 启动、还没汇报结果的一条命令。编号 n 是启动它的那次 `runTool` 的副作用编号，进程内唯一。
- 放手：`bash` 或 `job_wait` 等到时间或被催，命令还没跑完，调用返回，任务留在进程记录里。
- 通知：没有调用在等的任务结束了，`decide` 写进段的一条用户消息。它不是信，不进 `turn.queued`，所以不催。

类型（只加可选键）：

- `Process.jobs?: Job[]`。`Job` 是 `{ n, command, startedAt, seen, stopping? }`：`command` 截到 `JOB_COMMAND_MAX_BYTES`（300 字节，含截断的 `…`）；`startedAt` 取放手那一刻记录里的 `since`（发出这个副作用的时刻）；`seen` 是已经给模型看过的输出字节数；`stopping` 是“要结束它”，只有 `true` 才写。它只装“没有调用在等、结果还没汇报”的任务。没有任务时没有这个键，不是空数组；编号不重复。
- `Turn.notices?: Notice[]`：运行中到的任务结果，等安全点或本轮结束。`Notice` 是 `{ n, command, log, outcome }`。没有就没有这个键，不是空数组；编号不重复，也不在 `jobs` 里。
- 输入 `{ kind: "jobResult"; job: n; log; outcome }`：执行器看着的任务结束了。`outcome` 是 `{ status: "exited"; code; ms; tail }`、`{ status: "stopped"; ms; tail }` 或 `{ status: "lost" }`（没留下退出码）。`log` 是输出文件的路径，`tail` 是输出的最后几行，`ms` 是命令实际跑了多久，都由执行器按磁盘上的事实给。`decide` 不信执行器给的长度：进状态之前，`tail` 只留最后 `NOTICE_TAIL_MAX_BYTES`（4 KiB），`log` 截到 `NOTICE_LOG_MAX_BYTES`（400）。
- 输入 `{ kind: "jobStop"; job: n }`：要结束一个任务。和 `stop` 一样进信箱，所以请求不会丢。
- `toolResult` 的 `ok` 结果多一个可选键 `job`：`{ n, state: "running", seen }` 或 `{ n, state: "ended" }`。它和 `calls` 一样由执行器原样带上，`decide` 核对以后才认。
- 段里消息的 `tau`：通知是用户消息，`tau` 是 `{ letters: [], jobs: [{ n, command, outcome, code?, ms? }] }`（`command` 是截过的命令原文；`code` 只有 `exited` 有，`lost` 没有 `ms`）；工具结果的 `tau` 多一个可选键 `job: { n, state, own? }`，`filled` 改成可选。上层靠这两个键认任务和通知，靠 `own` 认哪条调用启动了任务，不解析文字。
- 投影：`self.jobs`、不处于 `idle` 的阶段的 `n`，见[投影与命令](#投影与命令)。

`decide` 的规则：

1. 工具结果带 `job.state` 是 `running`：n 等于这条结果的编号、待执行的调用解析成 `bash` 时，把任务加进 `jobs`；n 已经在 `jobs` 里时只更新 `seen`。别的情形不认。
2. 工具结果带 `job.state` 是 `ended`：把任务从 `jobs` 里拿掉，`turn.notices` 里同一个 n 的通知也拿掉。n 原来在这两处之一时，或者 n 就是这条结果的编号、调用又解析成 `bash` 时（等到结束的命令），这条工具结果的 `tau` 带 `job: { n, state: "ended" }`；两个到达顺序写出的段一样。别的情形不写：`job_wait` 问一个早就汇报过的编号，结果里没有它。
3. 一轮在等 `bash` 的时候结束（`endTurn` 时阶段是 `awaitingTool`，第一个待执行的调用解析成 `bash`）：把这条命令记进 `jobs`（`seen` 为 0）。走到这里只有两条路：
   - 工具结果是 `interrupted`（服务重启）：补给这个调用的结果写 `interruptedJob(n)`：`等待被打断：服务重启了。命令可能还在运行，它现在是任务 <n>。查明结果以后会通知你。`被打断的只是等待；命令的结果由启动对账报上来。
   - `stop`：任务标上 `stopping`，补的结果写 `stoppedJob(n)`：`已停止。正在结束这条命令（任务 <n>），结束以后会通知你。`执行器结束它，死讯作为 `jobResult` 回来，进程不被叫醒。
   - 两种结果都是错误，`tau` 是 `{ filled: "interrupted", job: { n, state: "running" } }`。
   - 这样命令在任何时刻都恰好处在三处之一：有调用在等（`effects` 里有它的行）、在 `jobs` 里、结果已经处理。停止抢在结果前面，或者停止以后还没杀完服务就崩溃，它都不会变成内核不知道却还在跑的命令。
4. `jobResult`，n 不在 `jobs` 里：丢弃，什么都不变。这保证每个任务只汇报一次。
5. `jobResult`，n 在 `jobs` 里：拿掉它，做成通知。进程在运行：加进 `turn.notices`。进程 `idle`，`ended` 缺省或是 `done`：把通知写进段，开新一轮（没有 `replyTo`，`hops` 为 0）。进程 `idle`，`ended` 是 `stopped`、`stepLimit` 或出错：把通知写进段，停在 `idle`，不叫醒（阶段、`since`、`lastEffect` 都不动）。这和排队的信在不是 `done` 时的处理一样。
6. 安全点和 `endTurn`：`turn.notices` 不空时，先写一条通知消息，再照旧写排队的信。`endTurn` 里 `done` 且有通知或有排队的信，就开新一轮。步数用完时通知和信一样留到 `endTurn`。
   - 输出的最后几行只在模型马上要读的时候才附上：安全点、`done` 以后开新一轮、通知叫醒了空闲的进程。只记不醒的通知（进程被停下、步数用完、出错）只写结论、命令和输出文件。
   - 一条消息里 k 个通知，每个的输出再截到 `min(NOTICE_TAIL_MAX_BYTES, NOTICES_TAIL_BYTES / k)`，`NOTICES_TAIL_BYTES` 是 8 KiB。
   - 这两条让通知消息有界。任务通常最多 `JOBS_MAX`（16）加 1 个：规则 3 不查上限，已有 16 个任务时，每停一次正在等的 `bash` 还会多记一个（它多半没启动过，约一秒内就报掉）。按 17 个算，堆在段末、没人读的通知约 15 KB；并成一条、带输出的约 23 KB。都小于 `MESSAGE_MAX_BYTES`；真超了有 `clip` 兜底。不这样，停下的进程攒的通知会在换段时把[用户原话块](#新段第一条的结构d116)和[简略视图](#旧段的简略视图d103)挤掉。
   - 换段时，带到新段的通知消息的 `tau.jobs` 合并进新段第一条的 `tau.jobs`。上层认通知的条件是“有 `jobs` 而且不是 `handoff`”。
7. `hurried(p)` 一个字不改：通知不在 `turn.queued` 里，所以不催。D104 的“什么信都算”照旧成立。
8. `stop`：正在等的那次调用被中止。等的是 `bash` 时按规则 3 记成要结束的任务；等的是 `job_wait` 时只是不等了，任务照跑；已经在 `jobs` 里的任务不动。
9. `fork` 不复制 `jobs`。换段不动 `jobs`。`reconfigure` 不动 `jobs`。
10. `jobStop`：n 在 `jobs` 里就标上 `stopping`，不在就丢弃。任何阶段都一样，不写消息，不改阶段，不开轮。

通知的文字（`notice.ts` 的 `noticeText`）：每个通知一段，多个通知之间空一行。

```text
（任务 <n> 结束：退出码 <N>，用时 <时长>）      exited
（任务 <n> 被结束，用时 <时长>）                stopped
（任务 <n> <没有留下退出码的那句>）             lost，没有用时和输出
命令：<命令>
输出文件：<路径>
<输出的最后几行>                                 要附时才有；超过上限时从下一个换行起，开头加一行 …
```

- 用时取执行器报的 `ms`，不用“写通知的时刻减启动时刻”：服务停了两小时再对账出来的任务，不能说它跑了两小时。写法：`47 秒`、`3 分 12 秒`、`2 小时 5 分`；负数当 0。
- 没留下退出码的那句是 `LOST_TEXT`：`没有留下退出码：运行它的 shell 在命令结束前就没了（被结束，或者机器重启），结果不明`。通知、`bash`、`job_wait`、`job_stop` 都用它。
- 简略视图和用户原话块按 `tau.jobs` 认通知，不靠文字（[旧段的简略视图](#旧段的简略视图d103)、[新段第一条的结构](#新段第一条的结构d116)）。

### 主动换段（`handoff`）

- 库内工具，没有参数，总是有。结果 `将在这批工具结果之后换段。`，`isError` 为假（[kb-store.md](kb-store.md#handoff)）。
- `continueTurn` 发现最后一条助手消息里有 `handoff` 调用、并且它的结果不是错误，就进入 `awaitingModel(handoff)`，不看阈值。算法是 `derive.ts` 的 `handoffRequested(segment, preset)`：调用和结果按位置配对，调用名经 `findTool` 解析，所以 `Handoff`、`functions.handoff:0` 也算（D109）。
- 补的结果（`INTERRUPTED`、`SKIPPED`）都是错误，所以没执行的 `handoff` 不触发换段。
- 同一批里的其他工具照常执行，批做完才到安全点。
- 不存状态：从最后一条助手消息和它的结果算出来。换段成功以后新段里没有助手消息，不会再换。
- 交接失败以后，下一封信一来又会立即换段。这和到阈值时一样，是有意的。

#### 换段信

D64 第 7 组：外面也能要求换段（模型调 `handoff` 工具之外的第三个触发）。`Letter.handoff?: true` 由协议的 `send` 的 `handoff` 布尔产生，只有 `true` 才写这个键（[kb-service](kb-service.md#线协议srcprotocolts)）。

- 三个时机：空闲时收信；安全点合并；一轮以 `done` 结束后，用排队的信开新一轮。每个时机都在写进段之后、`continueTurn` 之前，用 `wantsHandoff` 判一次，结果作为参数传给 `continueTurn`。
- 条件：这一批信里有带标记的，并且段里已有助手消息。成立时下一次调用的用途是 `handoff`。交接请求不带段末的用户消息，所以这封信原样带进新段，模型在新段里接着处理它。
- 标记只在信箱和 `turn.queued` 里，用掉以后就是 `phase.purpose`。不加阶段、输入种类、事务和状态。
- 其余情形标记作废，不留到下一轮：一轮不是以 `done` 结束时由 `endTurn` 合并的信；步数用完时没有合并的信；段里没有助手消息（新进程的第一封信、刚换段的新段开头）。没有触发换段的信也不再有标记：开新一轮时 `queued` 已清空。上层看 `final` 的结束原因，再用 `inspect` 或 `ps` 看段号，判断换没换成。
- 和阈值、`handoff` 工具同时成立：用途只有一个，只换一次。
- 交接调用进行中到的信：`onHandoff` 接受交接时，去掉 `turn.queued` 里各信的标记。否则换段后合并这批信时会再换一次。交接失败时信照常由 `endTurn` 合并，标记随之作废。
- `post`、`spawn`、`start` 不带这个参数。

### 快到阈值的提醒（D113）

[D113](kb-decisions.md#d113-快到换段阈值时提醒模型)。到阈值时的交接请求不许调工具，模型来不及先存状态。所以快到阈值时先告诉它一次，让它自己存、自己挑时机换段。

- 时机：`continueTurn` 里，用途已经算成 `turn` 之后、`enter` 之前。下面四条都成立才写：
  1. 用途是 `turn`。用途是 `handoff`（到阈值、成功的 `handoff` 调用、换段信）时不写。
  2. `contextUsed >= nearLine(preset)`。
  3. 当前段里还没有带 `tau.near` 的用户消息。
  4. 写进这条以后，`contextUsed` 仍低于 `handoffThreshold`。否则这一次本该是交接调用，提醒没用，不写。
- 形状：一条用户消息，经 `userMessage`，正文是字符串，`tau: { letters: [], near: true }`，时间戳 `env.now`。正文是 `nearNote(used, threshold)`：只写还剩约多少 token（取整到千），不写用量和阈值。写入不计步。
- 位置：总在一条别的消息后面，不会是段的第一条。安全点：在这批工具结果（和合并的信）后面。空闲收信开新一轮、`done` 后用排队的信开新一轮：在那条信后面。接受交接后接着 `continueTurn`：在新段第一条后面（新段一开头就过线时）。
- 每段最多一次：从段算，不存状态。模型没理也不再提醒。
- [重发](#重发d92)直接 `enter`，不经过 `continueTurn`，所以不重写。步数用完时 `continueTurn` 先走 `endTurn(stepLimit)`，不写。
- 换段：提醒在段末时（写完以后这次调用出错重发用完、或被停止，这一轮结束），交接请求照旧去掉它（它是段末的用户消息），接受交接时也不把它带进新段。见[流程：换段](#流程换段)第 3 步。
- `finalReply` 跳过它（[最终回复](#最终回复)），简略视图不渲染它（[旧段的简略视图](#旧段的简略视图d103)）。
- 冻结的是规则和 `tau.near`。`NEAR_RATIO` 和措辞是内部的，调它们不算改契约（[kb-contract](kb-contract.md#不算改契约)）。D116 把 `NEAR_RATIO` 从 0.95 调到 0.9，措辞改短，和第一条的改动在同一次契约变更里。上层只能用 `tau.near` 认它。
- 为什么写进段、只写一次，不像 D108 那样每次加在请求末尾：见 D113。简单说，预警区里是正常干活，每次在末尾会让每步的缓存都失效。

### 流程：换段

1. `continueTurn` 发现到阈值或者有成功的 `handoff` 调用，进入 `awaitingModel(handoff)`。`buildContext` 在末尾加交接指令。
2. 交接说明 = 回复里所有 `text` 块用换行连接，再去掉首尾空白。思考块不算。最后一次重发（`turn.retry.n` 等于 `RETRIES_PER_REPLY`，再不行就要报交接失败）时，回复里的调用全是 `handoff`（`findTool`，写法不同也算；`stop` 和 `toolUse` 都一样）的话，参数里的字符串值也按出现顺序并进来；有别的调用就不取参数；参数不是对象时当没有（D110）。
3. 接受的条件：`stopReason` 是 `stop`，或者重发时（`turn.retry` 有值）是 `length`，或者最后一次重发时是 `toolUse` 而回复里每个调用都是 `handoff`（没有调用也算）；并且交接说明不为空。调用不执行，回复不进段。接受时：
   - `segment` 变成 `{ seq: seq + 1, memoryView, contextView }`。没有待换配置时，`memoryView` 取 `env.memoryView`，`contextView` 取 `env.fresh.contextView`：上下文文件每次换段重读。有待换配置时见[换段时采用待换配置](#换段时采用待换配置)。
   - 新段的第一条消息是用户消息，时间戳 `env.now`。内容依次是：[用户原话块](#新段第一条的结构d116)、[旧段的简略视图](#旧段的简略视图d103)（两块放不下时没有，块后各空一行）、`HANDOFF_HEADER` + 交接说明；旧段末尾有用户消息时（从 `tailStart` 起），再接空行、`CARRY_HEADER`、空行和这些消息的正文，正文之间用空行连接；最后空一行写 `HANDOFF_FINAL`。没有正文（只有图片）的消息不占位。带 `tau.near` 的[提醒](#快到阈值的提醒d113)不带（D113）。结构的细节见[新段第一条的结构](#新段第一条的结构d116)。
   - 段末的用户消息两种形状都带：文本照上面接在后面，图片块原样带过去，按顺序。新段第一条按[张数和省略行](#张数和省略行)整理：留最后 `IMAGES_PER_MESSAGE` 张，文本连省略行不超过上限。没有图片时第一条仍是字符串，经 `clip` 截到上限。上限是 `MESSAGE_MAX_BYTES` 加上开头两块（用户原话块、简略视图）的字节数：块的预算已经另算，不占这 32 KiB。
   - 新段第一条带 `tau: { letters, handoff: true, note, jobs?, users?, usersOmitted?, brief? }`：`letters` 是带过去的信，位置平移，起点算上开头两块；`jobs` 是带过去的通知消息的 `jobs` 合并（有才写）；`note` 是说明正文的起止位置；`users` 和 `usersOmitted` 是原话条目，有条目或有省略就写，块没渲染出来也写；`brief` 是简略视图那一块的起止位置（见 [`tau`](#tau消息带的结构)）。
   - 用同一个 `turn` 执行 `continueTurn`：步数和排队的消息带到新段。
4. 没有写出说明：`stopReason` 是 `toolUse`（最后一次时，指带了 `handoff` 以外的调用），或者是 `stop`、`length` 或最后一次的 `toolUse` 但说明为空，或者第一次回复是 `length`（带不带文字都算，[D120](kb-decisions.md#d120-默认阈值给交接说明只留-8192)）。[重发](#重发d92)交接请求，用途仍是 `handoff`，`kind` 是 `handoff`，请求末尾在交接指令后加 `HANDOFF_RETRY`。次数用完才 `endTurn(turn, { error: "交接失败：" + (errorMessage ?? stopReason) })`。`stopReason` 是 `error`：同样重发，`kind` 是 `error`；用途 `turn` 时请求不变，交接请求只要重发过就带 `HANDOFF_RETRY`。接受时去掉 `turn.retry`。
5. 其它情况（`aborted`、`pending`、`deferred`、pi-ai 之外的值），和 4 里次数用完的情形：`endTurn(turn, { error: "交接失败：" + (errorMessage ?? stopReason) })`。不写交接回复，不开新段。排队的消息仍按 `endTurn` 合并写进旧段。
6. 失败后再发一条消息：新的一轮，`continueTurn` 立即再换段。新消息在段末，不进交接请求，所以请求和第一次相同。一直失败时，每条消息调用 1 + `RETRIES_PER_REPLY` 次模型（没有写出说明的重发请求多一段 `HANDOFF_RETRY`）。
7. 换段只发生在 `continueTurn` 里。这时所有工具调用都已有结果。

#### 旧段的简略视图（D103）

[D103](kb-decisions.md#d103-换段时带上旧段的简略视图)。交接说明会漏，漏了模型不知道。接受交接时，`decide` 把刚结束那段每条消息截成一行，写进新段第一条，模型一开头就看得到上一段做过什么。

这一块的样子：`BRIEF_HEADER` 一行；省略了行时，下一行写省略了几行；然后每条一行，旧的在前；最后一行 `BRIEF_END`。它在新段第一条里的位置见[新段第一条的结构](#新段第一条的结构d116)：前面是用户原话块，后面是交接说明块。D116 以前它排在交接说明后面。

**冻结的部分**（[kb-contract 的契约清单](kb-contract.md#契约清单)）：

- 预算 = 两个数里最小的（D116 起；之前是三个），单位是字节，算整块：前面的空行、`BRIEF_HEADER`、省略行（按最大长度算）、行、行之间的换行、`BRIEF_END` 都算在里面。
  1. `BRIEF_MAX_BYTES`（内部常量）。
  2. 新段离提醒线剩下空间的一半：`(提醒线 − 已用) ÷ 2`，向下取整，乘 `BYTES_PER_TOKEN`。D116 以前取离阈值的一半；改取提醒线，新段一开头就低于它，不会一开段就写提醒。已用是 `newSegmentUsed` 算的假想新段，第一条是用户原话块（有的话）+ `HANDOFF_HEADER` + 交接说明 + 带过去的那一截、`HANDOFF_FINAL` 和图片，不带这一块。提醒线和快照按换段时用的那份（有待换配置时是 `p.next`）。
- 第一条自己的字节（`HANDOFF_HEADER`、交接说明、带过去的那一截、`HANDOFF_FINAL`、图片省略行）已经超过 `MESSAGE_MAX_BYTES` 时（`room` 为负），两个块都不写：第一条本来就要被 `clip` 截。否则 `room` 只决定写不写，不再限制块的大小：`clip` 的上限已经加上了开头两块的字节数，块不占这 32 KiB。预算放不下固定文字加一行，也不写这一块，`tau` 也没有 `brief`。所以第一条不会被 `clip` 截，新段一开头离提醒线至少还剩一半，交接以后的检查也不会因为它失败。交接以后的检查照旧在前面做，不带这一块。
- 这一块在用户原话块之后、交接说明块之前。
- `tau.brief` 是 `[起, 止)`：从 `BRIEF_HEADER` 的第一个字到 `BRIEF_END` 的最后一个字之后，按 UTF-16 算，和信的 `at` 一样。第一条的文本被截过时，和 `at` 一起去掉。上层只能用它找到这一块，不许解析里面的行。
- 带过去的信，`at` 的起点算上这一块和用户原话块。

**内部的部分**（不进契约，调它们不用走改契约的程序；[D114](kb-decisions.md#d114-简略视图写思考成功的工具调用并进助手行) 调过一次）：

- 渲染哪些：刚结束那段从第 0 条到 `tailStart` 之前（段末带过去的那几条有全文，不渲染）。带 `tau.near` 的[提醒](#快到阈值的提醒d113)不渲染。再加上这段第一条里 `tau.brief` 那一块原有的内容行（以 `[` 开头的行）：它们是更早的段的行，排在前面，每行重新截到 `LINE_MAX_BYTES` 字节（行首紧跟 `思考：` 的行是升级前写的、来源不明，整行丢掉并计进省略的行数；`推理：` 的行照带，D115）。`BRIEF_HEADER`、`BRIEF_END` 和省略行不带，旧省略行里的数并进新的省略数。
- 刚结束的是第 1 段时，不带 `tau.brief` 里的行：第 1 段的第 0 条带着这一块，只可能是 `fork` 复制来的，里面的位置指的是源进程的段。
- **不嵌套**：第 0 条是上一次换段写的，渲染成一行 `交接说明：` 加说明的开头；那一块只取内容行，拿出来（不再包一层）；第 0 条带过来的信各占一行。所以每一行在新段里只出现一次。说明怎么取：有 `tau.note` 就按它切（D116，用户原话块不算说明）；没有它、第一条以 `LEGACY_HANDOFF_HEADER` 开头的是旧格式：说明从旧开头之后取到这一块前面的空行，没有这一块就取到 `CARRY_HEADER` 前；既没有 `tau.note`、又不是旧开头的是新格式被 `clip` 截过、位置丢了：整条文字的开头一行当说明，不去猜。
- 每行以 `[段号:序号] ` 开头，序号是段内序号。空白（含换行）合成一个空格。图片写 `[图片]`。除了带调用的助手行，每行最多 `LINE_MAX_BYTES` 字节。
- 用户消息：每封有 `at` 的信一行，人写的写 `用户：`，进程写的写 `信（来自 <进程 ID>）：`，后面写 `（原文见上）`：原文在[用户原话块](#新段第一条的结构d116)里，这里不重复（D116；D103、D114 写的是信的正文，库里旧行往下带时照旧）。没有带位置的信（旧消息、被截过的）整条一行，写 `用户：`。
  - 例外，任务的通知（有 `tau.jobs`、不是 `handoff` 的用户消息，[任务和通知](#任务和通知d117)）：不写 `用户：`，每个通知只写括号那一行（`（任务 n …）`）。它是命令的结果，不是人的话，不在第一遍，也不进用户原话块。
  - 库里旧段里还有 D90 时寄来的信，第一行形如 `[后台任务 <6 位十六进制>] 退出码 N`。`brief.ts` 的 `isNotice` 按这个正则认它，处理同上，只是去掉 `log：` 那一行。这条只为库里的旧段，新通知不靠文字。
- 助手消息，分两种：
  - 没有工具调用的，是一轮的最后回复：写 `回复：` 加文字块连起来。不写思考：结论在文字里。没有文字就不出行。
  - D115：只写明文来源的思考：`api` 是 `openai-completions`，签名是 `reasoning_content` 或 `reasoning`，模型 ID 不像 claude、anthropic、gemini。其余一律当加密来源，不写，不占“最近的”名额。明文思考的标签是 `推理：`，旧的 `思考：` 只留给升级前写的行（来源不明，往下带时整行丢掉）。理由见 [D115](kb-decisions.md#d115-简略视图和-history_dump-只带明文来源的思考)。下面“思考”“最近的”两条只对明文来源的思考说。
  - 有工具调用的：一行，依次是 `推理：` 加思考的摘录、`助手：` 加文字（最多 `NARRATION_MAX_BYTES` 字节）、`→ ` 加调用；没有的部分不写。各部分有自己的上限，整行不再截。
    - 思考：这条消息里的思考块（去掉 `redacted` 的）连起来，空白合成一个空格；空的不写。只读正文 `thinking`，不读签名。加密的思考因此不出 `推理：`，也不占“最近的”名额：pi-ai 把密文放在 `thinkingSignature`，正文是空串（OpenAI Responses、Bedrock、Gemini 没有摘要时），或是带 `redacted` 的占位文字（Anthropic 的 `redacted_thinking`）；有摘要的，正文是摘要，照写。超过上限时取开头一半和结尾一半，中间写 ` … `：开头常是上一个结果说明了什么，结尾常是接下来做什么、为什么。上限：“最近的”几条 `RECENT_THINK_MAX_BYTES`，其余 `THINK_MAX_BYTES`。
    - 最近的：从最后一条带调用的助手消息往前，有思考的消息依次算进来，每条记思考按 `RECENT_THINK_MAX_BYTES` 截时整行的字节数（连换行），累计不超过 `min(RECENT_MAX_BYTES, 行的预算 ÷ 4)`，第一条放不下的就停。换段前最后那几步的打算在这里，交接说明会漏。按整行算：前两遍最多用到四分之三，剩下的四分之一放得下这几行，第三遍不会一开头就停。
    - 调用：每个写工具名加参数的开头，用 `; ` 连，最多 `CALLS_MAX` 个，多的写 `; +N`。参数的开头：参数里的 `command`，没有就 `path`，再没有就第一个字符串值；去掉开头的 `cd <目录> && `，最多 `ARG_MAX_BYTES` 字节。
- 工具结果：按位置和调用配对，序号是结果的序号。
  - 成功的库外工具：不出行。调用已经在助手行的 `→` 后面；仓库里改了什么，Git 有。
  - 成功的库内工具：一行，工具名加参数的开头，再加 ` → ` 和结果第一行（例如 `spawn` 的新进程 ID），最多 `ARG_MAX_BYTES` 字节。库内工具按 `findBuiltin` 或 `findTool` 认名字（`Memory_Get` 也算）。
  - 失败的（含补的“被中断”“未执行”）：一行，行首加 `✗ `，再加工具名、参数的开头、`：`、结果第一行、` … `、结果最后一行，各最多 `ARG_MAX_BYTES` 字节，头尾相同只写一次。最后一行是 `[退出码 N]` 时，往前再取一行，退出码写在头前面。
  - 结果里以“注：”开头的行（D109 的兜底说明）不进视图，免得挤掉退出码和最后一行。
- 取法，三遍，都从新到旧，放不下就停：
  1. 信、用户消息和交接说明（通知和旧段的 D90 信除外），总量不超过行的预算（预算减去固定文字）的一半。失败的行不在这一遍：长程任务里退出码不为 0 的命令很多（`rg` 没搜到、测试没过），会把最早的任务挤掉。
  2. 回复，总量（连第一遍）不超过行的预算的四分之三。回复是一轮的结论，助手行变长以后，不单取一遍就会被挤掉（D114 的反例）。
  3. 还没取的行（含前两遍没放下的），总量不超过行的预算。
  4. 取到的按原来的顺序写出；没取到的在 `BRIEF_HEADER` 下一行写 `（放不下，省略了 N 行。）`。
- 旧行靠行首认是哪一种：第一遍认 `用户：`、`信（`、`交接说明：`，第二遍认 `回复：`。
- 多段滚动往下带，按长度限，不按段数限：越旧的行越先被挤掉。

#### 新段第一条的结构（D116）

[D116](kb-decisions.md#d116-新段第一条带用户原话块交接指令改短提醒线-09)。交接说明会漏，简略视图又把人的话截成一行。评测里最有效的办法是把用户和其他进程说过的原话一字不改带进新段，规则一直在眼前。所以第一条是五样，块与块之间空一行：

1. 用户原话块：`USERS_TITLE` 一行；省略了条目时，下一行写 `（更早的原话省略了 N 条）`；然后每条一行 `[段号:序号] 用户：原文`，进程写的写 `信（来自 <进程 ID>）：原文`，旧的在前。原文的换行保留，不压成一行。放不下标题加一条时没有这一块。
2. [旧段的简略视图](#旧段的简略视图d103)（预算不到一行时没有）。人的话在里面只写 `（原文见上）`。
3. 交接说明块：`HANDOFF_HEADER` + 交接说明。`HANDOFF_INSTRUCTION` 不让模型复述用户的要求。
4. 带过去的信：`CARRY_HEADER` + 正文（旧段末尾有用户消息时）。
5. 最后一行 `HANDOFF_FINAL`：叫模型先对照原话。

条目：

- 来源：刚结束那段从第 0 条到 `tailStart` 之前的用户消息，加上这一段第一条自己的 `tau.users`。有 `at` 的信每封一条；没有信结构的消息整条一条。任务的通知（有 `tau.jobs`、不是 `handoff` 的消息，和旧段里按旧正则认的 D90 信，见[旧段的简略视图](#旧段的简略视图d103)）不算人的话，不收；`tau.near` 的提醒不收；第一条自己的正文不收（说明和简略视图不是人的话），只收它带过来的信。
- 每封带过去的信至少一条：有 `at` 取原文；位置丢了（第一条被 `clip` 截过），或者消息没有文字：有图片写 `[图片]`，否则写 `LOST_ENTRY`（`（原文没能保留）`）。有 `at`、正文却是空的、又没有图片的信（子进程出错时寄来的空回信）不记：它没有话，不占块的位置。只有 `at` 丢了才写 `LOST_ENTRY`。
- 单条最多 `USER_ENTRY_MAX_BYTES`，超了取开头和结尾，中间写 `（中间省略 N 字节，原文用 history_dump 查）`。
- `tau.users` 存全部条目（旧的在前），合计超过 `USERS_STORE_MAX_BYTES` 时从旧的丢，丢掉的条数累加进 `tau.usersOmitted`。条目不管渲染没渲染都存；下一次换段直接读上一段第一条的 `tau.users`，不解析渲染出来的文字，所以原文里长得像位置或标题的行不会被认错。旧格式的第一条（D116 以前）没有 `tau.users`：它那一段的话只在简略视图的行里。

取法和预算：

- 从新往旧取，所有条目一视同仁，放不下就停。**不钉住最早一条**：最早的消息不一定是任务（用户的决定，D116）；持久的任务以后用 goal 机制。放不下时最早的话会被挤掉，`history_dump` 里还有。
- 原话块的预算 = 两个数里最小的，单位字节，算整块：`USERS_MAX_BYTES`；新段离提醒线剩下空间的一半（已用按“不带两个块”的假想新段算，包括 `HANDOFF_FINAL`）。再减去块后的两个换行。第一条剩下的字节（`room`）不在里面，只决定写不写（见简略视图的预算）。
- 简略视图的预算同[简略视图的预算](#旧段的简略视图d103)，但“已用”要算上原话块，算已用的假想第一条的 `clip` 上限也要加上原话块的字节数，不然带过去的信大时会被默认上限截掉。
- 简略视图里人的话写 `（原文见上）`，只给真的渲染进原话块的条目（按 `(段号, 序号)` 认）；被挤出块、或者块根本没写出来的，照 D114 写 300 字节的摘录，不留一行指向不存在的东西。往下带的旧行不改。
- 第一条的 `clip` 上限是 `MESSAGE_MAX_BYTES` 加上两个块的字节数：块的预算已经另算，不占这 32 KiB。所以第一条不会因为块被 `clip` 截。前提：不带块的新段（固定部分、记忆、上下文、说明、带过去的信、最后一行）已经低于提醒线；这时两个块各取剩余空间的一半，开头就仍低于提醒线，交接以后的检查也不会因为块失败。不带块的新段已经不低于提醒线时，块自然写不下，新段一开头会写一条提醒（D113），这和没有块时一样。

`tau`：`note` 是交接说明正文的 `[起, 止)`，不含 `HANDOFF_HEADER`；`brief` 是简略视图那一块的位置；`users`、`usersOmitted` 如上。位置都按 UTF-16 算，文本被 `clip` 截过时 `note`、`brief`、`at` 一起去掉，`users` 照留。上层只能用 `note` 和 `brief` 切第一条，不许按文字找标题。

**旧格式**：库里现有进程的当前段第一条是 D103、D114 的格式：`LEGACY_HANDOFF_HEADER` 开头，有 `tau.brief`，没有 `tau.note`、`tau.users`。往下带时仍认它（[旧段的简略视图](#旧段的简略视图d103)的“不嵌套”一条）。除此之外不写兼容代码。

#### 换段时采用待换配置

`onHandoff` 接受交接回复时，`p.next` 存在：

- 交接请求本身（让旧模型写说明）仍用旧快照，`buildContext(p)` 不变。
- 新段按 `p.next` 开：交接以后的检查（`newSegmentUsed`）、阈值、记忆视图、上下文视图，都按 `p.next` 和 `env.fresh`。
- 检查通过：`p.preset` := `p.next`，去掉 `p.next`；新段 `segment` = `{ seq: seq + 1, memoryView: fresh.memoryView, contextView: fresh.contextView }`。
- 检查不通过（新段一开头就到阈值）：照交接失败结束本轮，原因的末尾加 `；待换的配置已丢弃`（全文见[启动检查和交接以后的检查](#启动检查和交接以后的检查)），同时丢掉 `p.next`。进程回到旧快照继续用，不会陷进“每封信都交接失败”的循环。别的原因的交接失败（模型出错、空说明、工具调用）不丢 `p.next`：下一次换段再试。
- 带过去的用户消息里有图片：只在有 `p.next`、并且 `p.next.input` 不含 `image` 时，每张图才换成 `IMAGE_UNSUPPORTED`，和 `fork` 带 `to` 用同一段代码（[带 `to`：换角色](#带-to换角色)）。没有 `p.next` 时，图原样带过去。
- 没有 `p.next` 时，换段的行为和上面第 3 步一字不变，只有 `contextView` 在这里重取。

### 流程：会话配置（`reconfigure`）

[D71](kb-decisions.md#d71-会话配置reconfigure会话快照可改)。`reconfigure` 输入带的是服务算好的完整新快照 S，已经通过 `startError`。`decide` 不读文件，不查模型目录，只比较和采用。

快照的键分两类：

- 调用参数：`thinking`、`options`、`handoff`。
- 结构性字段：其余所有键，`id`、`workdir`、`model`、`tools`、`toolDefs`、`prompt`、`contextWindow`、`input`、`context`、`memory`。

任何阶段都处理，按顺序：

1. `p.preset` 换成当前快照，三个调用参数换成 S 的（S 没有的键去掉）。立即生效，进程在跑也行。
2. S 的结构性字段和 `p.preset` 的相等（稳定序列化后比较，纯函数）：去掉 `p.next`，待换的取消了。
3. 否则，阶段是 `idle`，并且当前段里没有助手消息，并且（S 的 `input` 含 `image`，或者当前段里没有任何图片块），并且当前段放得下 S：直接采用。`p.preset` := S；`p.segment` 的段号不变，`memoryView`、`contextView` 换成 `env.fresh` 的；去掉 `p.next`。段里没有助手消息，换了视图不改任何已有的回复。“放得下”：不用用量锚点的估算 `estimatedUsed`（用 S 和新的两个视图算系统提示词、工具描述，加上整段）低于 S 的换段阈值，`>=` 算放不下。口径和 `fork` 带 `preset` 的检查是同一个函数、同一个比较（[带 `to`：换角色](#带-to换角色)）。
4. 否则：`p.next` := S，换段时生效。

不写消息，不发回信，不改阶段，不开轮。

- 直接采用要求空闲、段里没有助手消息：在途的模型调用或工具调用拿着旧的提示词和工具清单，这时换了，会出现“调用了已被删的工具”。其余情形等换段。
- 段里有图、新模型又不收图时不直接采用：已有的消息不改写，直接采用会让下一次调用带着图失败。走第 4 条，换段时带过去的图换成 `IMAGE_UNSUPPORTED`（[换段时采用待换配置](#换段时采用待换配置)）。
- 段放不进 S 时不直接采用：换到小窗口后，没有助手消息的旧段（比如几条很长的用户消息、每一轮都出错）可能已经到了 S 的阈值，直接采用会让下一次调用就是带着整段的交接调用，超窗口失败。这时存 `next`，当前快照照常用；段里没有助手消息，换段时带过去的只是段末的用户消息，新段一开头的检查通过就采用，不通过就丢弃 `next`。
- 调用参数立即生效：已经发出的请求和副作用编号不变，下一次调用起用新值（执行器每次开始都重读进程记录，[kb-executor](kb-executor.md#调用模型actionsts)）。
- 步骤 1 和步骤 4 用的是同一个 S，所以 `p.next` 的调用参数总是和 `p.preset` 的一样：调用参数的改动立即生效，不会留在 `p.next` 里等换段。服务以 `p.next ?? p.preset` 为底造 S（[kb-service](kb-service.md#会话配置reconfigure)）。
- `revert` 是服务造的 S：S 就是当前的 `p.preset`，走步骤 2，取消待换配置。
- 信箱里排着不止一条 `reconfigure` 时，按到达顺序一条一条处理，后处理的赢。
- `p.next` 只有这里（存、取消、采用）和换段（采用、丢弃）会改，别处不许写它。
- 投影的 `self.pending` 从 `p.next` 和 `p.preset` 算（[投影与命令](#投影与命令)）。

## 决策

跨模块的决定见 [kb-decisions.md](kb-decisions.md)：D4（纯 `decide`）、D5（换段）、D17（单一来源、`failed` 并入 `idle`）、D18（每次调用模型都计步、`endTurn` 的两种补法、`length` 算错误）、D19（每个工具结果后检查阈值、工具被中断就结束本轮、交接调用带工具、`purpose` 存在阶段里）、[D22](kb-decisions.md#d22-换段阈值用量估算和记忆上限)（换段阈值、用量估算、段末的用户消息不进交接请求、工具调用太多的回复不写入）、[D71](kb-decisions.md#d71-会话配置reconfigure会话快照可改)（会话快照可改、待换配置）、[D72](kb-decisions.md#d72-上下文文件开段重读)（上下文文件、开段重读）、[D113](kb-decisions.md#d113-快到换段阈值时提醒模型)（快到阈值的提醒）、[D116](kb-decisions.md#d116-新段第一条带用户原话块交接指令改短提醒线-09)（新段第一条带用户原话块）。

模块内的决定：

- **调用参数立即生效，结构性字段换段时生效。** 提示词、工具和模型是在途请求手里拿着的东西：模型调用拿着旧的系统提示词和工具清单，工具调用拿着旧的工具定义。立即换了，会出现“调用了已被删的工具”。`thinking`、`options`、`handoff` 只在下一次调用时读，立即换没有这个问题。
- **直接采用只限空闲、段里没有助手消息，并且新模型收图或段里没有图，并且段放得下新快照。** 这时没有在途的调用，也没有模型回复过旧的系统提示词，也不会让下一次调用带着图去找一个不收图的模型，也不会让第一次调用就带着一个超过新阈值的整段去换段。
- **采用 `next` 的检查不通过就丢掉它。** 留着，每封信都会交接、每次都失败。丢掉以后进程用旧快照继续，用户再 `reconfigure` 一次。
- **工具结果按位置配对，不按 ID。** ID 来自模型，可能重复或为空：provider 不给 ID 时，pi-ai 填空串。结果总按调用的顺序写入，所以第 k 条结果属于第 k 个调用。
- **工具结果和用户消息都在 `decide` 里统一裁剪。** 库内工具、执行器送回的结果都经过 `onToolResult` 和 `toolResult`；空闲时的消息、合并的排队消息、新段第一条都经过 `userMessage`。信的头、两种形状、张数上限也只在这两个构造函数里做（[张数和省略行](#张数和省略行)）。`read` 和 `bash` 另外自己裁剪输出，巨大的结果不进信箱（[kb-tools.md](kb-tools.md)）。
- **种类不对的结果按过时丢弃。** 编号等于 `lastEffect`，但种类和阶段对不上，也丢弃。忠实的环境里不会出现。
- **运行时遇到 pi-ai 之外的 `stopReason`，按失败结束本轮，不抛错。**
- **上一轮没有正常结束，就在下一条用户消息前面加说明。** 段里不写失败的回复，也不写停止，模型否则看不出上一轮没做完。说明由 `idle` 带的 `ended` 算出，写进消息正文，不加新状态。措辞和理由见 [D25](kb-decisions.md#d25-上一轮没有正常结束时下一条消息加说明)。

## 认知模型

纯函数层是一个状态机：3 个阶段、7 种输入、2 种副作用。处理一条输入只看进程记录和当前段（加上环境里的时间和开段视图）。

判断一次修改是否越界：

- 进内核的功能不加阶段，阶段固定是 3 个。
- 不在状态之外加可变字段。
- 不推翻[不变量](kb-contract.md#不变量)。
- 能从段算出的值不存。
- `p.preset` 只经 `reconfigure`（调用参数立即换，结构性字段在满足[直接采用的条件](#流程会话配置reconfigure)时直接采用）和换段采用 `p.next` 改变；`p.next` 的写法见[流程：会话配置](#流程会话配置reconfigure)。别处改它：越界。
- 调用模型必须经过 `continueTurn`，这样才计步。
- 结束一轮必须经过 `endTurn`，这样每个工具调用都有结果。
- 写入用户消息必须经过 `userMessage`，写入工具结果必须经过 `toolResult`，这样才裁剪、限张数。
- `lastEffect` 只在 `enter` 里加一。

### 不变量

`test/invariants.ts` 的 `assertInvariants(p, seg, relaxed = false)`。纯函数层测试每处理一条输入就检查一次。存储层的不变量复用它，再检查待办副作用表和信箱，见 [kb-store.md](kb-store.md#存储层不变量)。

总是成立：

- `lastEffect` 是非负整数，段号是正整数。
- 工作段的第一条（如果有）是用户消息。
- 每条带工具调用的助手消息后面，紧跟它的结果：顺序相同，`toolCallId` 和 `toolName` 与调用相同，中间没有别的消息。
- 没有孤立的工具结果。只有最后一条助手消息可以缺结果，缺的是末尾连续的一段。
- `jobs` 有值时不空，编号不重复。`turn.notices` 有值时不空，编号不重复，也不在 `jobs` 里（拿掉任务时才做成通知）。

按阶段：

| 阶段 | 不变量 |
|---|---|
| `idle` | 结果齐全；`effectOf` 为 `null`。`ended` 缺省：这个进程自己还没跑过一轮，段号 1；段是空的（`start`，`lastEffect` 为 0），或者是复制来的前缀（`fork` 带 `before`，`lastEffect` 沿用源进程的）。有 `ended` 时：取值合法、段不空；`lastEffect >= 1`（`fork` 不带 `before` 建出来的进程沿用源进程的 `lastEffect` 和结束原因，同样满足） |
| `awaitingModel` | 运行中的通用约束；结果齐全；最后一条不是助手消息；`effectOf` 是 `callModel(lastEffect, purpose)`；用途的两条蕴含：用量到阈值或者最后一条助手消息里有成功的 `handoff` 调用，推出 `purpose` 是 `handoff`；`purpose` 是 `handoff`、两者又都不成立，推出段末是用户消息、段里有助手消息（[换段信](#换段信)） |
| `awaitingTool` | 运行中的通用约束；有缺结果的调用；`effectOf` 是 `runTool(lastEffect, 第一个缺结果的调用)`；已经写过至少一个结果时，用量没到阈值 |

消息形状（总是成立）：用户消息的 `content` 是字符串，或者一个可有可无的文本块加至少一张图片；工具结果最多一个文本块，在最前；工具结果和段号大于 1 的段的第一条，图片不超过 `IMAGES_PER_MESSAGE`。

提醒（总是成立，D113）：一段里带 `tau.near` 的用户消息最多一条，它不是段的第一条。

运行中的通用约束：`1 <= steps <= STEPS_PER_TURN`；`retry` 有值时 `kind` 合法、`1 <= n <= RETRIES_PER_REPLY`、`n < steps`，并且阶段是 `awaitingModel`；`lastEffect >= steps`；`queued` 是信件数组；`hops` 是非负整数；`replyTo` 没有重复；段不空。

`reconfigure` 改了 `handoff` 以后，上表里和阈值有关的三处可能不成立：`awaitingModel` 里“用量到阈值，用途是 `handoff`”和“用途是 `handoff` 而用量没到阈值，只能是换段信”，`awaitingTool` 的“已经写过至少一个结果时用量没到阈值”。`purpose` 是进入时的判断，不随新阈值重算（[坑点](#坑点)）。所以 `assertInvariants` 的第三个参数 `relaxed` 为真时，这三处不检查，两个方向的不一致都允许。与阈值无关的“最后一条助手消息里有成功的 `handoff` 调用，用途就是 `handoff`”照查，其余不变量也不放松。放宽的范围很窄：从进程在运行中（阶段不是 `idle`）收到一条把 `handoff` 改成不同值的 `reconfigure` 起，到发出下一个副作用（`lastEffect` 变了；[重发](#重发d92)保持原用途，不算）或回到 `idle` 为止。测试辅助 `feed`（纯函数层）和 `assertStoreInvariants`（存储层，传一个进程 ID 的集合）各自记着这个范围。进程空闲时改 `handoff`，不放宽。

测试辅助另外检查：

- `test/kernel/helpers.ts` 的 `feed`：冻结旧状态、输入和环境，`decide` 改动它们就抛错；段号只能不变或加一，且新段之前没有消息；用 `World.relaxed` 记着上面的放宽范围，传给 `assertInvariants`。
- `test/kernel/random.test.ts`：同样的输入给同样的结果；`lastEffect` 每次变 0 或 1；不变时副作用不变，或者回到了 `idle`；被丢弃的输入什么都不改；累计用量只在不丢弃的 `ok` 模型结果上增加，增量等于那条回复的用量。信有四种发送者（用户的信、进程的信、带 `replyTo` 的、回信），信和工具结果随机带图片块（每封信最多 2 张）。随机序列里也有 `reconfigure`（新快照随机改调用参数和结构性字段，偶尔是 `revert`），`assertInvariants` 照跑（见上面的放宽）；每条 `reconfigure` 和每次接受或丢弃 `next` 的换段之后，按[流程：会话配置](#流程会话配置reconfigure)检查结果，并统计取消、直接采用、因段放不进新快照而存 `next`、其余存 `next`、换段采用、丢弃各发生过几次。每条输入之后检查回信：一轮结束时 `out` 的收件人、正文、头和跳数都按[寄出的规则](#回信)算出；其余时候 `out` 为空。

## 投影与命令

```ts
function observe(p, segment, siblings, now): Projection;

interface Projection {
  now: Instant;
  self: ProcessView & {
    segment: number;                       // 段号
    segmentAge: number | null;             // 本段开始多久；段空时为 null
    context: { used: number; window: number; threshold: number }; // threshold 是换段阈值
    messages: number;                      // 当前段的消息条数
    usage: Usage;                          // 累计用量，跨段
    pending?: { fields: string[] };        // 有待换配置时：它和当前快照结构性字段里不一样的键名；没有 next 就没有这个键
    jobs?: { n: number; command: string; age: number; stopping?: true }[]; // 放手了、结果还没汇报的任务（D117），取自进程记录；没有就没有这个键
  };
  siblings: ProcessView[];                 // 挂记忆时同一个记忆库（可跨预设）、无记忆时同一个预设且无记忆的运行中其他进程（D112）
  sameDir?: ProcessView[];                 // 同一个工作目录（不分大小写）、不处于 idle 的其他进程，不看预设（D78）；observe 总是给
  children: ProcessView[];                 // parent 是自己、不处于 idle 的进程
  idleChildren: number;                    // parent 是自己、处于 idle 的进程个数
  running?: number;                        // 传入的全部进程里不处于 idle 的个数（D78）；observe 总是给
}

interface ProcessView { id: ProcessId; preset: string; memory?: string; model: string; phase: PhaseView; age: number; since?: Instant; parent?: ProcessId }

type PhaseView =
  | { tag: "idle"; ended?: Ended }
  | { tag: "awaitingModel"; purpose: Purpose; steps: number; queued: number; n?: number }
  | { tag: "awaitingTool"; steps: number; queued: number; n?: number };  // n：当前副作用的编号（记录里的 lastEffect），不处于 idle 的阶段才有；类型里是可选键（契约只加可选键），observe 总是给
```

- 只给时刻和时长，单位毫秒。`age = now - createdAt`。`queued` 只给条数。
- `parent` 没有时没有这个键。`children` 和 `siblings` 都从传入的全部进程记录里按条件挑，保持传入的顺序；子进程也可能同时是兄弟。只看直接的子进程，不含孙子。空闲子进程的 ID 不在投影里：要找，就按 `parent` 从协议 `ps` 的投影里挑。
- `sameDir`、`running`（D78）：和 `siblings`、`children` 各自独立，不去重；去重在 `self` 的文字里做（[kb-store](kb-store.md#self)）。`sameDir` 比较的是快照里 `workdir` 字符串的小写，不处理 junction、符号链接和 8.3 短名。`running` 是对传入记录的计数：`self`、`ps` 传全部进程，含自己；`watch` 传 `[p]`，用不到。写成可选键，因为契约只加可选键，`observe` 总是给。
- `context.threshold` 是 `handoffThreshold(快照)`，含预设的 `handoff`。
- `self.pending.fields`（D71）：`next` 和 `preset` 的结构性字段里不一样的键名，由 `snapshot.ts` 的 `pendingFields` 算。取值只有 `model`、`prompt`、`tools`、`workdir`、`context`、`memory`，按这个顺序排。`toolDefs` 的内容变了算 `tools`；`contextWindow`、`input` 是按 `model` 查目录得来的，算 `model`；`memory` 按 `memoryNs` 归一比较，旧快照补上显式 `memory` 键不算变化（D112）。没有 `next` 时 `self` 里没有 `pending` 这个键。它放在 `self` 里，因为协议的 `watch` 的 `update` 只带 `self`，界面靠它知道有待换配置。`self` 工具的文字是同一份（[kb-store](kb-store.md#self)）。`next` 本身不在投影里：要看新快照的全部内容，用协议的 `inspect` 读进程记录。
- `self.jobs`（[D117](kb-decisions.md#d117-任务命令从出生就是任务内核记住它结果走运行循环回来)）：直接取自进程记录的 `jobs`，不再从段里的文字推。`age = max(0, now - startedAt)`；标着 `stopping` 的带 `stopping: true`。没有任务时没有这个键。
- 阶段的 `n`（D117）：不处于 `idle` 的阶段带它，是当前副作用的编号，也就是记录里的 `lastEffect`，和 `watch` 的 `text` 事件里的 `n` 是同一个。等的是 `bash` 时它就是任务号：界面刚打开、命令又暂时没有新输出时，靠它知道该读哪个输出文件。
- `messages` 是当前段的消息条数；`usage` 是进程记录里的累计用量，不是从段里算的。
- `idle` 阶段的出错原因经 `endedReason` 截短（先截到 1024 字节再把换行换成空格）。进程记录里存的仍是原文。运行中的进程没有结束原因，所以只有空闲的自己会出现截短的原因。
- 本地时间、时区和文本格式在纯函数层外：`self` 在事务里（[kb-store.md](kb-store.md#self)），`tau ps` 在 CLI 里（[kb-service.md](kb-service.md#tau-ps-的文字格式)）。
- 纯函数层不加命令。Agent 通过库内工具 `self` 看到投影。

## 入口

| 文件 | 内容 |
|---|---|
| `src/kernel/types.ts` | 全部类型、`unreachable` |
| `src/kernel/notice.ts` | 通知的文字：`noticeText`、`tailOf`、`LOST_TEXT` 和通知的上限常量（D117） |
| `src/kernel/decide.ts` | `start`、`decide`（含 `reconfigure` 一支、任务和通知的规则、换段时采用 `next`）、`effectOf`、`hurried`、`continueTurn`、`endTurn`、`sendReplies`（回信）、`endedNote`（上一轮的说明）、`header`、`render`、`fit`、`userMessage`、`toolResult`、`addUsage`、`INTERRUPTED`、`SKIPPED` |
| `src/kernel/snapshot.ts` | 会话快照的比较（D71），纯函数：`pendingFields`（`next` 和 `preset` 的结构性字段差在哪些键，换成对外的名字，投影的 `self.pending` 用它）、`sameStructure`（结构性字段是否相等，稳定序列化后比较，`decide` 的 `reconfigure` 用它；稳定序列化不递归，用显式的栈，见[坑点](#坑点)）、`withCallParams`（`base` 的结构性字段加 `from` 的三个调用参数，`from` 没有的键结果里也没有；`decide` 和服务造 S 都用它） |
| `src/kernel/derive.ts` | 派生值（含 `limits` 的 `contextMax`）、`clip`、`utf8Bytes`、`finalReply`、`endedText`、`endedReason`、常量 |
| `src/kernel/loop.ts` | `sameErrors`、`loopNote`、`LOOP_NOTE_AT`、`LOOP_NOTE_MAX_BYTES`（D108；不导入 `derive.ts`，免得成环） |
| `src/kernel/context.ts` | `buildContext`、`tailStart`、`systemPrompt`（含上下文一节）、记忆和上下文两个标题常量、`toolDescriptions`、交接文本、`IMAGE_UNSUPPORTED` |
| `src/presets/tooldefs.ts` | 读工具定义（不在 `kernel` 里，格式见 [kb-tools](kb-tools.md#工具定义)） |
| `src/kernel/observe.ts` | `observe` |
| `src/kernel/tools.ts` | 工具描述、记忆的四个上限 |
| `test/invariants.ts` | `assertInvariants(p, seg, relaxed)` |
| `test/kernel/helpers.ts` | 内存里的 `World`（含 `relaxed`）、`feed`、`reply`、`toolDone` |
| `test/kernel/flow.test.ts` | 第 5 节每一行流程和丢弃规则 |
| `test/kernel/handoff-last.test.ts` | 交接请求的最后一次重发（D110）：写了说明又调 `handoff`、说明写在参数里、写法不同的 `handoff`、前两次不变、带别的调用（`stop` 和 `toolUse` 一样）或说明为空仍失败、参数是 `null` 不抛 |
| `test/kernel/derive.test.ts` | 字节估算、只取整一次、输出上限和阈值、`clip`、`finalReply`、`endedText` |
| `test/kernel/safepoint.test.ts` | 安全点投递和 `handoff` |
| `test/kernel/hurried.test.ts` | D104：`hurried` 只在 `awaitingTool` 且 `queued` 不空时为真；`awaitingModel` 里有排队的信不算，进了 `awaitingTool` 才算；工具运行中来信变真，批没做完仍真，安全点信并进段后变假 |
| `test/kernel/handoff-letter.test.ts` | 换段信：三个时机各生效一次；段里没有助手消息、非 `done` 结束、步数用完时作废；和阈值或 `handoff` 工具同时成立只换一次；交接中到的信去掉标记 |
| `test/kernel/reconfigure.test.ts` | 会话配置：调用参数在三个阶段都立即换；结构性字段在空闲、段里没有助手消息、新模型收图或段里没有图、段放得下新快照时直接采用并重取视图，否则存 `next`（段里有图而新模型不收图、窗口换小而段放不进，也存 `next`；`>=` 算放不下，和 `fork` 带 `preset` 一致）；嵌套 5000 层的快照比较不爆栈；`next` 被再次 `reconfigure` 替换，换回和当前一样就取消；换段采用 `next`（快照、阈值、记忆视图、上下文视图、系统提示词都是新的）；交接以后的检查在 `next` 上失败：丢弃 `next`、旧快照不变、不死循环；别的原因的交接失败不丢 `next`；新模型不收图片时带过去的图换成说明；`fork` 不带 `next`；投影的 `self.pending` |
| `test/kernel/context-view.test.ts` | 上下文视图（D72）的纯函数部分：`CONTEXT_VIEW_MAX_BYTES`；系统提示词的三段顺序，没有视图时一字不变，模型请求带上下文一节，没有锚点的用量估算也算上它；`limits` 的 `contextMax` 和 `startError`，没声明 `context` 时数字和文字不变，声明了才多一项，窗口刚好够或差 1 token 的边界；`newSegmentUsed` 带 `contextView`，各部分分开报；`start`、`fork`（不带 `to` 复制、带 `to` 用新的）的视图；视图算进 `fork` 带 `to` 的估算 |
| `test/kernel/letters.test.ts` | 信的头和合并、两种形状、工具结果和新段第一条的张数、换段带全部段末消息 |
| `test/kernel/observe.test.ts` | 投影 |
| `test/kernel/jobs.test.ts` | D117：规则 1 到 10（放手、结束、等待被打断、`jobResult` 的丢弃和三种阶段、安全点和 `endTurn`、`jobStop`）；两种到达顺序最后状态一致；通知的文字、截断和总量上限（反例：停下的进程收 8 条各 5000 字节的通知，换段后用户原话块和简略视图还在）；用户原话块和简略视图按 `tau.jobs` 认通知；换段带 `jobs`；`self.jobs`；`fork` 和 `reconfigure` 不动 `jobs` |
| `test/kernel/memory-ns.test.ts` | D112：`memoryNs`、`toolsFor`、`limits`、`pendingFields` 旧快照归一、`observe` 跨预设同库与无记忆兄弟分组 |
| `test/kernel/since.test.ts` | `since` 在各转移上的值，`fork` 的 `since`，投影带 `since` |
| `test/kernel/near.test.ts` | D113：过预警线写一条提醒（位置、形状、`tau`、不计步）；同段不写第二次；用途 `handoff` 的三种触发不写；写了就到阈值不写；开新一轮和安全点合并的信之后；提醒在段末时换段不带它、信的 `at` 照旧；简略视图不渲染；出错结束时回信正文不变；重发不重写；请求里带它、去掉 `tau`；`reconfigure` 调低 `handoff` 后过新线 |
| `test/kernel/handoff-users.test.ts` | D116：新段第一条的顺序和最后一行；原话保留换行，往下带两次不丢、不把助手写的“[1:0] 用户：”当原话；预算小时从新往旧取、省略数对、单条超长从中间截；说明很长时原话块没写、`tau.users` 仍在；带过去的信只有图片、第一条被 `clip` 截过时仍记一条；提醒线 0.9、提醒的措辞；新段用量低于提醒线 |
| `test/kernel/loop-note.test.ts` | D108：段末连续 3 步同名同错加提示（次数、工具名、错误第一行）；不到 3 步、错误不同、工具名不同、段末成功、信或成功一步隔开，都不加；一步多个调用；D92 提示优先；交接请求不加；超长的工具名和错误截短，不超过 `LOOP_NOTE_MAX_BYTES`；提示不入库 |
| `test/kernel/retry.test.ts` | D92：五条重发路径（空回复、`length`、`stop` 带调用、换段、流出错）各自的重发、次数用完和计数；`retry` 的清除；请求末尾的提示；重发期间来信；崩溃；步数用完 |
| `test/kernel/usage.test.ts` | 累计用量：每种回复都加，丢弃的和被中断的不加 |
| `test/kernel/context.test.ts` | 系统提示词、工具描述、交接请求去掉段末用户消息 |
| `test/kernel/acceptance.test.ts` | 换段不会无限循环；5 种窗口下，主路径和三条角落路径的交接请求加交接说明放得进窗口；工具调用太多时只留放得下的前几个，交接请求照样放得进窗口（D87） |
| `test/kernel/handoff-fit.test.ts` | D118、D120：交接请求超过上限时换结果、去掉最后几步；段不变、配对合法；放得下时不改；先省图再缩；输出上限；算出的阈值下只有贴着最坏情况才缩；开高过又撤掉时照缩；没写出说明的重发缩得更紧，说明拿到整个输出上限；流出错的重发不收紧 |
| `test/kernel/fork-preset.test.ts` | `fork` 带 `to`：快照和记忆视图来自新预设；图片换成说明、形状对；估算和新阈值的边界；用量锚点放行而估算拒绝的反例 |
| `test/kernel/replies.test.ts` | 回信：每种结束原因、最终回复在合并之前算、排队的信里的 `replyTo`、每个进程一封、跳数 |
| `test/kernel/random.test.ts` | 带种子的随机序列（含 `reconfigure`）；每轮结束时 `out` 的收件人、正文、头和跳数都按[寄出的规则](#回信)检查 |
| `test/kernel/longrun.test.ts` | 长跑：进程记录和当前段有上界 |
| `test/kernel/regressions.test.ts` | 审查发现的缺陷的最小反例 |
| `test/kernel-imports.test.ts` | import 和纯度扫描 |

只跑纯函数层测试：`node --test "test/kernel/*.test.ts" test/kernel-imports.test.ts`。完成门槛见 AGENTS.md。

## 坑点

- **按 ID 配对。** 重复或为空的 ID 会让进程永远等一个“已有结果”的调用。`pendingCalls` 和 `endTurn` 都按位置算。验证：`regressions.test.ts` 的重复 ID 用例，`assertInvariants` 的配对检查。
- **过时的结果。** 编号不对、进程 `idle`、种类不对的结果一律丢弃。每个工具都有新编号，所以上一个工具迟到的结果不会被当成下一个的。验证：`flow.test.ts` 的“4.2 丢弃过时和重复的结果”。
- **安全点并入的信，这一轮可能随后异常结束。** 信已经在段里，模型还没写出回复，这一轮就被停止、出错、`length`、工具调用太多、交接失败，或者交接以后步数用完。最终回复是空串，寄信方收到正文为空的回信。下一封信前面的 D25 说明会告诉模型这一点。
- **回信的最终回复要在合并排队的信之前算。** 顺序是补工具结果、算最终回复、寄回信、再合并。先合并，段末就是用户消息，最终回复成了空串，等回信的进程拿不到这一轮的答案。验证：`replies.test.ts` 的“最终回复在合并排队的信之前算”。
- **并入的信会在新旧两段里各有一份。** 换段时它在旧段末尾，也原样带进新段的第一条。数“这条信出现几次”的测试要跳过新段的第一条。
- **步数用完时安全点不合并。** 先查步数，再合并。合并以后再 `continueTurn` 会让发起这一轮的进程拿到空串，而不合并时它拿到最后一条助手消息的正文。
- **换段循环靠步数收住。** 固定部分加记忆到阈值的预设，被启动检查挡在门外，不会进来。差得不远的（固定部分离阈值不到一份交接说明），新段的第一条还会把新段推到阈值，由交接以后的检查兜住：每封信交接一次就以交接失败结束，不会空转到 `stepLimit`。`stepLimit` 仍是最后一道保险：带过去的信让新段到阈值时检查不拦，照常再换一次段，每次换段都计步。不要让交接调用不计步。验证：`acceptance.test.ts`，`images.test.ts`。
- **小窗口由启动检查挡住。** 没写 `handoff` 时，窗口小于 27,307 阈值就不大于 0，窗口再大一点，固定部分加记忆也可能到阈值。`start` 和 `spawn` 在读出快照时检查（`fork` 带 `preset` 和 `reconfigure` 造新快照时也检查），不通过就启动失败，用户马上知道（[启动检查和交接以后的检查](#启动检查和交接以后的检查)）。通过的预设里，最坏的新段（全部工具、32 KiB 的记忆视图、32 KiB 的第一条消息）仍可能要约 79K 以上；64K 窗口装不下这个最坏的新段（见[换段阈值](#换段阈值)、[D80](kb-decisions.md#d80-记忆视图的上限从-16-kib-放到-32-kib)）。
- **64K 窗口收图片时阈值很低。** 阈值只有 17,520。带图的信赶上换段时，新段的第一条可能已经超过阈值，于是再换一次段。这一次，信的原文和图被概括进交接说明，图从此丢失。
- **`IMAGE_TOKENS` 只量过一批模型。** 它取全部测量值、文档上限和 5000 里的最大值。以后收图片的预设换成没量过的模型，先量（量法和量过哪些模型见 [D42](kb-decisions.md#d42-第-6-步量-image_tokens核实收图片)，对照的文档估算见 [D48](kb-decisions.md#d48-量-image_tokens-的文档估算和思考级别重试的需求来源)）。最大的测量值 4,763 离 5000 只差 5%。算少了，证明的前提就不成立，请求可能超过窗口。
- **请求里的旧图是成批省略的，库里不变。** 一次请求最多带最近的 K 张；超出时从最早的起整批省略 B 张的整数倍，换成一行说明。这改变旧消息在请求里的样子，是“换段是唯一缩短上下文的办法”的例外（[D40](kb-decisions.md#d40-第-6-步前一半的选择)）。省略只在 `buildContext` 里做，`contextUsed` 的估算仍按全部图片算：宁可高估。
- **2 字节一个 token 是证明的前提。** 阈值检查只看估算。真实分词低于它时，误差按字节累加。误差只在两次真实用量之间累加。一次回复读回多个结果时，每个都少算。最后一次 `turn` 调用之前少算的部分，会让那次回复的用量超过 T + OUT。所以第 2、5、6、8 步都可能不成立，`turn` 调用本身也可能超过窗口。补的结果（S）里随机的 ID 也会被少算：在用的 opencode-go 的 ID 是 `call_` 加 24 个十六进制字符。超过窗口时，同一个请求每次重试都同样失败。量过的数见 [D24](kb-decisions.md#d24-真模型验收)，风险和应对见设计稿的[风险](../docs/design/mvp.md#风险)。
- **在等模型时停止或失败，只靠下一条消息里的说明告诉模型。** 这时段里不写回复，也不写标记。排队的消息照常合并写入。段末是那条用户消息、合并的排队消息，或者最后的工具结果。不加说明时，模型可能把没做完的请求当成还要做的事（[D24](kb-decisions.md#d24-真模型验收)）。在工具运行中停止或被中断时，模型另外还能看到“被中断，结果未知”。
- **说明只加在空闲时收到的消息上。** 合并的排队消息不加，一轮只说一次。停止的说明把排队的消息也一并取消。说明是消息正文，存进段，换段时跟着带过去。不要改成假的助手消息，理由见 [D25](kb-decisions.md#d25-上一轮没有正常结束时下一条消息加说明)。验证：`flow.test.ts` 的“上一轮没有正常结束”。
- **不要在 CLI 或服务的边上截断消息。** 上限只在 `decide` 的 `userMessage` 里检查。边上再截一次是第二个来源，也管不到合并的排队消息和带过来的消息。`turn.queued` 保持原样，直到在安全点或本轮结束时写进段。服务不另设上限（图片除外：入口按[图片的入口检查](kb-service.md#图片)检查，不合格就拒绝，不截断）；经 CLI 发来的消息受 Windows 命令行（32,767 个 UTF-16 单元）限制。
- **交接请求不能带段末的用户消息。** 它们可能在阈值之后才到，大小不受阈值约束。带上它们，停止、步数用完或交接失败之后再发的大消息会让交接请求超过窗口。验证：`acceptance.test.ts` 的三条角落路径。
- **换段失败时旧段也会变。** “旧段不变”只指没有交接说明、没有新段。排队的消息照样合并写进旧段。
- **失败的回复不能写进段。** 写进去会让最后一条助手消息的用量变成 0，上下文用量退回字节估算。
- **`decide` 抛错会卡住整个信箱。** 事务回滚，输入留在信箱最前面，而处理输入总取全局最早的一条（见 [kb-store.md](kb-store.md)）。`decide` 只对不可能的状态抛错，外部来的怪值（未知 `stopReason`、巨大的结果）都要按普通失败处理。
- **`decide` 里不要展开可能很长的数组。** `Math.max(...turn.queued.map(...))` 在排队信超过约 12 万封时抛 `RangeError`；换成 `reduce` 折叠。触发要进程一直等着、队列里攒到十几万封，但不值得留一条能抛错的路。验证：`regressions.test.ts` 的“排队的信多到十几万封”。
- **`clip` 不能拷贝整串。** 它只数一次全长字节，再扫描保留的头尾。拷贝过整串时，一亿多字符的结果在事务里让 V8 中止。它也不拆开代理对。上限小于省略说明那一行时，输出只有说明行，会超过上限。验证：`regressions.test.ts`。
- **交接调用也带工具。** 这样请求前缀不变。代价是模型可能回 `toolUse`：重发交接请求，请求里的 `HANDOFF_RETRY` 要求这次不调工具、只写文字（请求仍带 `tools`）；重发用完才算交接失败。最后一次重发时，写了说明又只调 `handoff` 的回复照样收下（D110）；`HANDOFF_RETRY` 说“没有写出交接说明”，对这样的模型不准，它是参与启动检查的量，不改。请求不去掉 `tools`：Bedrock、Anthropic 可能拒绝带工具调用历史却没有工具定义的请求，而且前缀会变（[D92](kb-decisions.md#d92-弱模型兜底可恢复的模型失败重试不结束这一轮)）。
- **`purpose` 是进入时的判断。** `reconfigure` 改了 `handoff` 以后，已经存下的 `purpose` 可能和现算的阈值不一致，两个方向都可能：改低以后，用途 `turn` 的调用等着时用量已经到了新阈值；改高以后，用途 `handoff` 的调用等着时用量其实没到新阈值。不重算，`purpose` 就是进入等待时的决定（[D19](kb-decisions.md#d19-第四轮审查fable-52-复审-d18-之后的文档)）。下一次 `continueTurn` 起按新阈值判断；重发（D92）也保持原用途，所以不一致会保持到重发结束。`assertInvariants` 从运行中改了 `handoff` 起，到发出下一个副作用或回到 `idle` 为止，不检查这几处（[不变量](#不变量)）。
- **`Input` 的字段名不能叫 `process`。** `test/kernel-imports.test.ts` 的扫描把 `.process.` 当成被禁用的全局，所以 `reconfigure` 带新快照的字段叫 `preset`。
- **纯函数里遍历工具定义的 `parameters`，不能递归。** 工具定义只受 16 KB 的大小限制，嵌套的数组或对象能有几千层，递归会爆调用栈；`decide` 一抛错，这条输入就留在信箱队头，所有进程卡住，服务重启也起不来。`snapshot.ts` 的稳定序列化用显式的栈。`JSON.stringify` 自己有栈深限制（Node 24 上嵌套的数组约 4700 层），读工具定义时的大小检查就用它，所以更深的定义进不来，在读文件那一步报错，什么都没写。
- **待换配置要等换段才生效。** 满足[直接采用的条件](#流程会话配置reconfigure)时直接采用，否则存 `next`，等下一次换段（到阈值、`handoff` 工具或[换段信](#换段信)）。要马上换，只能发换段信，它要段里已有助手消息才生效。
- **换段时旧模型写交接说明。** 交接请求用旧快照，所以旧模型出故障时，`next` 里的新模型一直采用不了，换不了模型。这时用 `fork` 带 `preset`（[D52](kb-decisions.md#d52-fork-带-preset给进程换角色)）。
- **提醒可能被一步跨过去。** 预警区（阈值的 10%，D116 起；之前 5%）比一步的增长还窄时，用量从线下一步到了阈值，用途直接是 `handoff`，没有提醒。128K 窗口的预警区约 8,300 token，比一个没检查的工具结果还小。这时和 D113 之前一样（[快到阈值的提醒](#快到阈值的提醒d113)）。
- **提醒数“这一段有没有”，不数“现在的线”。** `fork` 复制来的段里已有提醒，或者 `reconfigure` 调了 `handoff`，这一段都不再提醒。
- **采用 `next` 的那次换段，请求前缀变了。** 系统提示词和工具描述换成新的，提示词缓存失效一次。当前段不原样保留：新段只有交接说明和带过去的信。

## 关联模块

- [kb-store.md](kb-store.md)：处理输入的事务、同步待办副作用表、库内副作用；`fresh` 何时算、上下文视图怎么拼。
- [kb-service.md](kb-service.md)：`reconfigure` 请求的校验和新快照的构造。
- [kb-executor.md](kb-executor.md)：执行 `effectOf` 算出的库外副作用；看着任务，汇报 `jobResult`。
- [kb-tools.md](kb-tools.md)：`read`、`write`、`edit`、`bash`、`job_wait`、`job_stop` 的行为，任务的磁盘层。
- [kb-memory.md](kb-memory.md)：`Memory` 接口、记忆的规则和上限。
- [设计稿第 9 节](../docs/design/mvp.md#9-自省)、[kb-service.md](kb-service.md#tau-ps-的文字格式)：`self`、`tau ps` 怎样呈现投影。
- [kb-decisions.md](kb-decisions.md)、[kb-overview.md](kb-overview.md)。
