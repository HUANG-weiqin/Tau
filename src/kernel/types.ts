// 内核的全部类型。外部类型只能 import type（见 .knowledge/kb-kernel.md）。
import type { AssistantMessage, Context, ImageContent, TextContent, SimpleStreamOptions, ThinkingLevel, Tool, ToolCall, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";

export type { AssistantMessage, ImageContent, ToolCall, ToolResultMessage, UserMessage };

/** 信件和工具结果的内容块。图片的 data 将写成 `blob:<hash>`（设计稿第 5.6 节）。 */
export type Content = TextContent | ImageContent;

/** 一封信在用户消息里的结构（D64 第 3 组）。`at` 是正文在消息文本里的起止位置，按 UTF-16 算；文本被截过的消息没有。 */
export interface LetterMeta {
  from: Sender;
  hops: number;
  replyTo?: ProcessId;
  handoff?: true;
  at?: [number, number];
}

/** 用户或其他进程说的一句话（D116）。`from` 是发信进程的 ID，用户说的没有它。 */
export interface UserEntry { seg: number; i: number; from?: string; text: string }

/** `decide` 写的用户消息带的结构。消息文本：`content` 是字符串时就是它，是数组时是第一个文本块。`after` 是上一轮的结束原因（说明在正文里，不在任何 `at` 里）；`handoff` 表示新段的第一条。发给模型前去掉。 */
export interface UserTau {
  letters: LetterMeta[];
  after?: Ended;
  handoff?: true;
  /** 新段第一条里简略视图那一块的起止位置，UTF-16，和 `at` 一样（D103）。 */
  brief?: [number, number];
  /** 新段第一条里交接说明正文的起止位置（不含标题），UTF-16（D116）。旧格式的第一条没有它。 */
  note?: [number, number];
  /** 新段第一条里用户原话块的条目；块放不下或没渲染时也存，往下带直接读它（D116）。 */
  users?: UserEntry[];
  /** `users` 之外更早被丢掉的条数（D116）。 */
  usersOmitted?: number;
  /** 快到换段阈值的提醒（D113）：每段最多一条，不是第一条。 */
  near?: true;
  /** 任务的结果通知（D117）：这条用户消息不是信，`letters` 是空的。`code` 只有 `exited` 才有。 */
  jobs?: { n: number; command: string; outcome: JobOutcome["status"]; code?: number; ms?: number }[];
}

/** `decide` 补的工具结果：被中断，或者未执行；`job` 是这个结果和任务有关（D117）。 */
export interface ToolTau {
  filled?: "interrupted" | "skipped";
  /** `own`：这个结果是启动任务 n 的那次 bash 调用自己的。 */
  job?: { n: number; state: "running" | "ended"; own?: true };
}

/** 工作段里只有这三种消息。`tau` 是内核写的可选结构，旧消息没有。 */
export type Message = (UserMessage & { tau?: UserTau }) | AssistantMessage | (ToolResultMessage & { tau?: ToolTau });

export type ProcessId = string;
/** 毫秒时间戳。 */
export type Instant = number;

export type PresetTool = "read" | "write" | "edit" | "bash" | "memory" | "agents";

/** 工具定义（`~/.tau/tools/<name>.json`，设计稿 5.5），默认值已补上。名称、说明和参数给模型看；命令、超时和输出方式给执行器。 */
export interface ToolDef {
  name: string;
  description: string;
  parameters: Tool["parameters"];
  command: string;
  /** 秒，1 到 600。 */
  timeout: number;
  output: "text" | "content";
}

/** 启动时冻结的预设。 */
export interface PresetSnapshot {
  id: string;
  workdir: string;
  /** `<provider>/<model-id>` */
  model: string;
  tools: PresetTool[];
  /** 预设 `tools` 里写的工具定义，按写的顺序。启动时冻结，之后改文件不影响这个进程。 */
  toolDefs: ToolDef[];
  prompt: string;
  contextWindow: number;
  /** 模型能收的输入，从模型目录冻结。含 `image` 才会有图片（设计稿第 5.6 节）。 */
  input: ("text" | "image")[];
  /** pi-ai 的思考级别。预设没写就没有这个键，调用模型时不传 `reasoning`。 */
  thinking?: ThinkingLevel;
  /** 换段阈值，token，正整数。预设没写就没有这个键；写得比算出的值高时有上限（D118，见 `handoffThreshold`）。 */
  handoff?: number;
  /** 预设里一行 JSON 写的调用参数，白名单见 `presets/load.ts`。执行器先铺它，再铺内核自己的键。预设没写（或写 `{}`）就没有这个键。 */
  options?: PresetOptions;
  /** 上下文文件（D72）：每次开段重读进系统提示词的文件，相对 `workdir` 或 Windows 绝对路径，写的原样。没写就没有这个键。 */
  context?: string[];
  /** 记忆库的命名空间（D112）。没有这个键时，`tools` 里有 `memory` 就当预设 ID 是命名空间；都没有就是没有记忆。 */
  memory?: string;
}

/** 预设能带的 `streamSimple` 参数：pi-ai 转发、能用 JSON 写、又不归内核管的键。 */
export type PresetOptions = Pick<SimpleStreamOptions, "temperature" | "cacheRetention" | "transport" | "timeoutMs" | "websocketConnectTimeoutMs" | "maxRetryDelayMs" | "metadata" | "thinkingBudgets" | "samplingParams">;

/** 累计用量：这个进程所有模型调用的 token 之和（设计稿第 5.8 节）。 */
export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** 放手了、结果还没汇报的任务（D117）。`n` 是启动它的那次 `runTool` 的副作用编号；`seen` 是已经给模型看过的输出字节数。 */
export interface Job {
  n: number;
  command: string;
  startedAt: Instant;
  seen: number;
  /** 已经要求结束它，死讯还没到（D117）。 */
  stopping?: true;
}

/** 任务的结局：`tail` 是输出的最后几行，执行器读好；`lost` 是服务或机器重启时它已经不在了，没有留下退出码。 */
export type JobOutcome = { status: "exited"; code: number; ms: number; tail: string } | { status: "stopped"; ms: number; tail: string } | { status: "lost" };

/** 运行中到的任务结果，等安全点或本轮结束时写进段（D117）。`log` 是输出文件的路径。 */
export interface Notice {
  n: number;
  command: string;
  log: string;
  outcome: JobOutcome;
}

/** 执行器随工具结果带来的任务事实（D117），`decide` 核对以后才认。 */
export type JobReport = { n: number; state: "running"; seen: number } | { n: number; state: "ended" };

export interface Process {
  id: ProcessId;
  preset: PresetSnapshot;
  createdAt: Instant;
  /** `memoryView`、`contextView` 都是开段时的快照（D72）。`contextView` 旧记录没有，缺省当空。 */
  segment: { seq: number; memoryView: string; contextView?: string };
  /** 待换配置（D71）：结构性字段的改动，下一次换段被接受时才采用。没有就没有这个键。 */
  next?: PresetSnapshot;
  /** 最后发出的副作用编号，从 0 开始。进程在等的副作用就是这个编号。 */
  lastEffect: number;
  phase: Phase;
  /** 建好后不变。CLI 建的进程没有。 */
  parent?: ProcessId;
  usage: Usage;
  /** 进入当前阶段、或者发出当前副作用的时刻（D64 第 4 组）：`start`、`fork` 写建进程的时刻，`enter`、`endTurn` 写 `env.now`。运行中排队的信不动它。旧记录没有。 */
  since?: Instant;
  /** 放手了、结果还没汇报的任务（D117）。没有任务时没有这个键。 */
  jobs?: Job[];
}

/** 发信的人：用户（人，或者上层程序），或者另一个进程。`reply` 有值表示这是回信。 */
export type Sender = { kind: "user" } | { kind: "process"; id: ProcessId; preset: string; reply?: { ended: Ended } };

/** 信箱里的一封信。`hops` 是它被进程之间的信一路引出来的跳数；`replyTo` 有值时，处理它的那一轮结束时把最终回复寄给那个进程。 */
export interface Letter {
  from: Sender;
  content: Content[];
  hops: number;
  replyTo?: ProcessId;
  /** 换段信（D64 第 7 组）：只由协议的 `send` 产生，只有 `true` 才写这个键。生效的条件和时机见 `decide`。 */
  handoff?: true;
}

export interface Turn {
  steps: number;
  /** 运行中到的信，原样存放；写进段时才渲染。 */
  queued: Letter[];
  /** 本轮已经写进段的信的最大跳数。 */
  hops: number;
  /** 本轮结束时要寄回信的进程，去重。 */
  replyTo: ProcessId[];
  /** 可恢复的模型失败后重发同一个请求（D92）：失败的种类和这一种已经重试了几次。只在重试期间有值，好的回复被接受时去掉。 */
  retry?: { kind: "empty" | "length" | "handoff" | "error"; n: number };
  /** 运行中到的任务结果（D117），等安全点或本轮结束时写进段。没有就没有这个键。 */
  notices?: Notice[];
}

export type Purpose = "turn" | "handoff";

export type Phase =
  | { tag: "idle"; ended?: Ended }
  | { tag: "awaitingModel"; turn: Turn; purpose: Purpose }
  | { tag: "awaitingTool"; turn: Turn };

export type Ended = "done" | "stepLimit" | "stopped" | { error: string };

export interface ToolResultContent {
  content: Content[];
  isError: boolean;
}

/** 工具定义在结果里声明的库内动作（D64 第 10 组）：名字和参数，由 `handleNext` 执行。 */
export interface DeclaredCall {
  name: string;
  arguments: Record<string, unknown>;
}

export type Input =
  | { kind: "letter"; letter: Letter }
  | { kind: "modelResult"; n: number; outcome: { status: "ok"; message: AssistantMessage } | { status: "interrupted" } }
  | { kind: "toolResult"; n: number; outcome: { status: "ok"; content: ToolResultContent; calls?: DeclaredCall[]; job?: JobReport } | { status: "interrupted" } }
  /** 任务的结果（D117）：执行器看着的任务结束了。`log` 是输出文件的路径。 */
  | { kind: "jobResult"; job: number; log: string; outcome: JobOutcome }
  /** 有人要结束任务 `job`（D117）：只在记录里标上 `stopping`，不写消息，不改阶段。 */
  | { kind: "jobStop"; job: number }
  | { kind: "stop" }
  /** 新的会话快照（D71），由服务算好、已过启动检查。字段名不能叫 `process`：`test/kernel-imports.test.ts` 的扫描把 `.process.` 当成被禁用的全局。 */
  | { kind: "reconfigure"; preset: PresetSnapshot };

export interface Env {
  now: Instant;
  /** 这个进程的记忆库现在的视图；没有记忆库时为空。 */
  memoryView: string;
  /** “可能被采用的那份快照”的开段视图（D71、D72）。只在需要时由存储层算：处理换配置的输入，和接受交接的那一条模型结果。别的输入没有。 */
  fresh?: { memoryView: string; contextView?: string };
}

export type Effect =
  | { kind: "callModel"; n: number; purpose: Purpose }
  | { kind: "runTool"; n: number; call: ToolCall };

export type ModelRequest = Omit<Context, "messages"> & { messages: Message[] };

export interface Versioned {
  value: string;
  brief: string;
  updated: Instant;
  version: number;
}

/** 记忆接口（见 .knowledge/kb-memory.md）。全部同步。写（set、delete）在调用方的事务里执行，随事务提交或回滚；读（view、get、entries、namespaces）也可以由服务在事务外直接调。view(ns) 的 UTF-8 字节数永远不超过 MEMORY_VIEW_MAX_BYTES；set 拒绝会超出的写入。 */
export interface Memory {
  view(ns: string): string;
  /** 这个 ns 的全部键，按键的 UTF-8 字节序排。 */
  entries(ns: string): (Versioned & { key: string })[];
  /** 有键的全部 ns，按 UTF-8 字节序排。 */
  namespaces(): string[];
  get(ns: string, key: string): Versioned | null;
  /** `expected: null` 表示这个键现在必须不存在。按键、值、摘要、版本、视图的顺序检查；`bytes` 是超出的那一项的字节数。`put.now` 记成这一行的更新时间。 */
  set(
    ns: string,
    key: string,
    put: { value: string; brief: string; now: Instant },
    expected: number | null,
  ): { ok: true; version: number } | { ok: false; current: Versioned | null } | { ok: false; over: "key" | "value" | "view"; bytes: number };
  delete(ns: string, key: string, expected: number): { ok: true } | { ok: false; current: Versioned | null };
}

/** `Memory` 的写入失败形状：版本冲突（带最新值），或超出上限。 */
export type MemoryFailure = Extract<ReturnType<Memory["set"]>, { ok: false }>;

/** 协议的一项记忆写入（见 .knowledge/kb-memory.md）。`set` 的 `brief` 可以没有，没有时用 `briefOf(value)`。 */
export type MemoryOp = { kind: "set"; ns: string; key: string; value: string; brief?: string; expected: number | null } | { kind: "delete"; ns: string; key: string; expected: number };

/** CLI 寄来的信：用户的信，一个文本块，跳数 0，不要回信。 */
export function userLetter(text: string): Extract<Input, { kind: "letter" }> {
  return { kind: "letter", letter: { from: { kind: "user" }, content: textContent(text), hops: 0 } };
}

/** 一段文本的内容块。 */
export function textContent(text: string): Content[] {
  return [{ type: "text", text }];
}

export function unreachable(x: never): never {
  throw new Error(`unreachable: ${JSON.stringify(x)}`);
}
