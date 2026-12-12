// 能从工作段算出来的值都在这里算，不存（见 .knowledge/kb-kernel.md）。
import { CONTEXT_HEADING, contextSection, fixedPrompt, MEMORY_HEADING, memorySection, systemPrompt, toolDescriptions } from "./context.ts";
import { CONTEXT_VIEW_MAX_BYTES, findTool, MEMORY_BRIEF_MAX_BYTES, MEMORY_VIEW_MAX_BYTES, memoryNs } from "./tools.ts";
import { unreachable } from "./types.ts";
import type { AssistantMessage, Ended, Instant, Message, PresetSnapshot, Process, ToolCall } from "./types.ts";

/** 每轮最多调用多少次模型（D68）。 */
export const STEPS_PER_TURN = 1024;
/** 按字节估算用量时，多少字节算一个 token。常见文本至少约 2 字节一个 token，所以宁可估高。 */
export const BYTES_PER_TOKEN = 2;
/** 工具结果和 decide 写入的用户消息共用的字节上限，超出时保留头尾。 */
export const MESSAGE_MAX_BYTES = 32 * 1024;
/** 工具结果和新段的第一条消息，最多带多少张图片。 */
export const IMAGES_PER_MESSAGE = 2;
/** 一张图片算多少 token，不看字节（设计稿 5.6）。暂定值，要不低于在用模型一张图的真实 token 数。 */
export const IMAGE_TOKENS = 5000;
/** 结束原因的字节上限。provider 的报错可能很长，原文由 CLI 显示给用户。 */
export const ENDED_REASON_MAX_BYTES = 1024;
/** `post` 和 `spawn` 寄出的信，跳数超过它就失败（设计稿 5.3）。回信不受限制。 */
export const HOPS_MAX = 1024;
/** 一次回复的可恢复失败（空回复、length、换段没写出说明、流出错）最多重发几次（D92）。 */
export const RETRIES_PER_REPLY = 2;
/** 一个进程最多同时有多少个任务（D117）。工具层检查，内核不查。 */
export const JOBS_MAX = 16;
/** 记进 `Job.command` 的命令最多多少字节，截了加 `…`（D117）。 */
export const JOB_COMMAND_MAX_BYTES = 300;
/** 阈值之上留给交接请求末尾的消息（指令加重试提示）、补的结果、消息框架和估算误差的 token。 */
export const MARGIN_TOKENS = 4096;

export function tokens(bytes: number): number {
  return Math.ceil(bytes / BYTES_PER_TOKEN);
}

/** 一次回复最多输出多少 token：窗口的 1/8。执行器请求时再取它和模型上限中较小的。 */
export function outputMax(p: PresetSnapshot): number {
  return Math.floor(p.contextWindow / 8);
}

/** R：一个没检查的工具结果最多多少 token。收图片的预设再加一份满张数的图片。只看快照。 */
export function resultReserve(p: PresetSnapshot): number {
  return tokens(MESSAGE_MAX_BYTES) + (p.input.includes("image") ? IMAGES_PER_MESSAGE * IMAGE_TOKENS : 0);
}

/** 预设写的 `handoff` 最多到窗口的这个比例（D118）。 */
export const HANDOFF_MAX_RATIO = 0.9;

/** 没写 `handoff` 的换段阈值：阈值之上放得下一次回复、一个没检查的工具结果、交接说明的输出和余量。 */
function computedThreshold(p: PresetSnapshot): number {
  return p.contextWindow - 2 * outputMax(p) - resultReserve(p) - MARGIN_TOKENS;
}

/** 换段阈值。`handoff` 不高于算出的值时照写的来；高过时最多到窗口的九成，还要给一次回复留地方（D118）。 */
export function handoffThreshold(p: PresetSnapshot): number {
  const computed = computedThreshold(p);
  if (p.handoff === undefined || p.handoff <= computed) return p.handoff ?? computed;
  return Math.min(p.handoff, Math.floor(p.contextWindow * HANDOFF_MAX_RATIO), handoffRequestMax(p));
}

/** 这次请求要不要按窗口缩（D118）：阈值开高了，或请求加一次回复超过窗口。后一种按证明在没开高时不会有。 */
export function needsFit(p: Process, messages: readonly Message[]): boolean {
  return handoffThreshold(p.preset) > computedThreshold(p.preset) || contextUsed(p, messages) + outputMax(p.preset) > p.preset.contextWindow;
}

/** 交接请求最多多少 token，超过就缩请求（D118）：窗口减余量，再减给交接说明留的输出。 */
export function handoffRequestMax(p: PresetSnapshot): number {
  return p.contextWindow - MARGIN_TOKENS - Math.min(outputMax(p), 8192);
}

/** 这次请求最多要多少输出：一次回复的上限；要按窗口缩时再和窗口里剩下的取较小的，至少 1（D118）。执行器再和模型的上限取小。 */
export function requestOutputMax(p: Process, messages: readonly Message[]): number {
  const max = outputMax(p.preset);
  if (!needsFit(p, messages)) return max;
  return Math.min(max, Math.max(1, p.preset.contextWindow - contextUsed(p, messages) - MARGIN_TOKENS));
}

/** 快到换段阈值的提醒线占阈值的比例（D113；D116 从 0.95 改成 0.9）。内部常量。 */
export const NEAR_RATIO = 0.9;

/** 提醒线：用量到这里，下一次调用前写一条提醒（D113）。 */
export function nearLine(p: PresetSnapshot): number {
  return Math.floor(handoffThreshold(p) * NEAR_RATIO);
}

/** 固定部分的 token：预设提示词、工作目录那一行、工具描述。口径和 `contextUsed` 一样。 */
export function fixedTokens(p: PresetSnapshot): number {
  return tokens(utf8Bytes(fixedPrompt(p)) + utf8Bytes(JSON.stringify(toolDescriptions(p))));
}

/** 一份快照的限度，单位 token：固定部分、记忆视图的上界（没有记忆库时是 0）、上下文视图的上界（没有声明 `context` 时是 0）、换段阈值。只看快照。 */
export interface Limits {
  fixed: number;
  memoryMax: number;
  contextMax: number;
  threshold: number;
}

export function limits(p: PresetSnapshot): Limits {
  return {
    fixed: fixedTokens(p),
    memoryMax: memoryNs(p) === undefined ? 0 : tokens(utf8Bytes(MEMORY_HEADING) + MEMORY_VIEW_MAX_BYTES),
    contextMax: p.context !== undefined && p.context.length > 0 ? tokens(utf8Bytes(CONTEXT_HEADING) + CONTEXT_VIEW_MAX_BYTES) : 0,
    threshold: handoffThreshold(p),
  };
}

/** 启动检查（设计稿 5.6）：固定部分加记忆和上下文的上界要低于阈值。通过时返回 null，否则返回失败的原因。声明了 `context` 才多一项上下文的上界。 */
export function startError(p: PresetSnapshot): string | null {
  const { fixed, memoryMax, contextMax, threshold } = limits(p);
  if (fixed + memoryMax + contextMax < threshold) return null;
  const context = contextMax > 0 ? `，上下文的上界 ${contextMax} token` : "";
  return `预设 ${p.id} 的窗口太小，装不下：固定部分 ${fixed} token，记忆的上界 ${memoryMax} token${context}，换段阈值 ${threshold} token`;
}

/** 假想的新段开头：只有一条消息 `first`，记忆视图是 `view`，上下文视图是 `contextView`（缺省没有）。返回它的用量和各部分的 token。 */
export function newSegmentUsed(p: Process, view: string, first: Message, contextView = ""): { used: number; fixed: number; memory: number; context: number } {
  const probe: Process = { ...p, segment: { seq: p.segment.seq + 1, memoryView: view, ...(contextView === "" ? {} : { contextView }) } };
  return { used: contextUsed(probe, [first]), fixed: fixedTokens(p.preset), memory: tokens(utf8Bytes(memorySection(view))), context: tokens(utf8Bytes(contextSection(contextView))) };
}

/** 一条消息实际发出的原始 UTF-8 字节数，不算 JSON 外壳和转义。工具调用的参数本来就按 JSON 发，所以按 JSON 算。 */
export function messageBytes(m: Message): number {
  switch (m.role) {
    case "user":
      return typeof m.content === "string" ? utf8Bytes(m.content) : sum(m.content.map(blockBytes));
    case "assistant":
      return sum(m.content.map(blockBytes));
    case "toolResult":
      return utf8Bytes(m.toolCallId) + utf8Bytes(m.toolName) + sum(m.content.map(blockBytes));
    default:
      return unreachable(m);
  }
}

function blockBytes(c: Exclude<Message["content"], string>[number]): number {
  switch (c.type) {
    case "text":
      return utf8Bytes(c.text);
    case "thinking":
      return utf8Bytes(c.thinking);
    case "toolCall":
      return utf8Bytes(c.id) + utf8Bytes(c.name) + utf8Bytes(JSON.stringify(c.arguments));
    case "image":
      return IMAGE_TOKENS * BYTES_PER_TOKEN;
    default:
      return unreachable(c);
  }
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

/** UTF-8 字节数。孤立的代理项按替换字符算 3 字节。 */
export function utf8Bytes(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (isHigh(c) && isLow(s.charCodeAt(i + 1))) {
      n += 4;
      i++;
    } else n += width(c);
  }
  return n;
}

/** 摘要：值的 UTF-8 字节数不超过 `budget` 字节时原样返回，否则取前 `budget` 字节（缺省 `MEMORY_BRIEF_MAX_BYTES`），按码点累加，不切断字符和代理对。 */
export function briefOf(value: string, budget = MEMORY_BRIEF_MAX_BYTES): string {
  if (utf8Bytes(value) <= budget) return value;
  let bytes = 0;
  let out = "";
  for (const ch of value) {
    const w = utf8Bytes(ch);
    if (bytes + w > budget) break;
    bytes += w;
    out += ch;
  }
  return out;
}

export function usageOf(m: AssistantMessage): number {
  const u = m.usage;
  return u.totalTokens || u.input + u.output + u.cacheRead + u.cacheWrite;
}

/** 上下文用量（token）：最后一条用量不为 0 的助手消息，加上它之后的消息的估算。估算只在总字节数上取整一次。 */
export function contextUsed(p: Process, segment: readonly Message[]): number {
  for (let i = segment.length - 1; i >= 0; i--) {
    const m = segment[i]!;
    if (m.role === "assistant" && usageOf(m) > 0) return usageOf(m) + tokens(sum(segment.slice(i + 1).map(messageBytes)));
  }
  return estimatedUsed(p, segment);
}

/** 不用锚点的估算：系统提示词、工具描述和整段，按字节算。`fork` 换预设时用它：旧段里的用量是旧模型、旧固定部分的。 */
export function estimatedUsed(p: Process, segment: readonly Message[]): number {
  return tokens(utf8Bytes(systemPrompt(p)) + utf8Bytes(JSON.stringify(toolDescriptions(p.preset))) + sum(segment.map(messageBytes)));
}

/** 本段开始时间：本段第一条消息的时间戳。 */
export function segmentStartedAt(segment: readonly Message[]): Instant | undefined {
  return segment[0]?.timestamp;
}

/** 最后一条助手消息里的工具调用，和它之后的工具结果。按位置配对，不按 ID：结果总是按调用的顺序写入，而 ID 来自模型，可能重复或为空。 */
function lastTurn(segment: readonly Message[]): { calls: ToolCall[]; results: Message[] } | undefined {
  const i = segment.findLastIndex((m) => m.role === "assistant");
  const last = segment[i];
  if (last?.role !== "assistant") return undefined;
  return { calls: last.content.filter((c): c is ToolCall => c.type === "toolCall"), results: segment.slice(i + 1).filter((m) => m.role === "toolResult") };
}

/** 待执行的工具调用：最后一条助手消息里，还没有结果的工具调用。 */
export function pendingCalls(segment: readonly Message[]): ToolCall[] {
  const t = lastTurn(segment);
  return t === undefined ? [] : t.calls.slice(t.results.length);
}

/** 主动换段：最后一条助手消息里有 `handoff` 调用（名字经 `findTool` 解析，`functions.handoff:0` 也算，D109），并且它的结果不是错误。补的结果都是错误，所以没执行的 `handoff` 不算。不存状态，从段算。 */
export function handoffRequested(segment: readonly Message[], preset: PresetSnapshot): boolean {
  const t = lastTurn(segment);
  return t !== undefined && t.calls.some((c, k) => findTool(preset, c.name)?.name === "handoff" && t.results[k]?.role === "toolResult" && !t.results[k].isError);
}

/** 最终回复：从段尾往前，遇到用户消息之前的最后一条助手消息的正文。换段提醒（D113）当它不存在。 */
export function finalReply(segment: readonly Message[]): string {
  for (let i = segment.length - 1; i >= 0; i--) {
    const m = segment[i]!;
    if (m.role === "user") {
      if (m.tau?.near === true) continue;
      return "";
    }
    if (m.role === "assistant") return m.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("");
  }
  return "";
}

/** 出错原因：先 clip，再把回车和换行换成空格。顺序不能反：clip 插进去的省略标记也带换行。 */
export function endedReason(error: string): string {
  return clip(error, ENDED_REASON_MAX_BYTES).replace(/[\r\n]/g, " ");
}

/** 结束原因的文字，`self` 和回信的头共用。永远只有一行。 */
export function endedText(e: Ended): string {
  if (typeof e === "object") return `出错：${endedReason(e.error)}`;
  switch (e) {
    case "done":
      return "正常结束";
    case "stepLimit":
      return "步数用完";
    case "stopped":
      return "被停止";
    default:
      return unreachable(e);
  }
}

/** 超出字节上限时保留头尾，中间换成一行说明。只扫描保留的部分和一次全长计数，不拷贝整串。 */
export function clip(text: string, maxBytes: number = MESSAGE_MAX_BYTES): string {
  const total = utf8Bytes(text);
  if (total <= maxBytes) return text;
  const marker = (n: number) => `\n…（中间省略 ${n} 字节）…\n`;
  const budget = Math.max(0, Math.floor((maxBytes - utf8Bytes(marker(total))) / 2));
  const head = text.slice(0, edge(text, budget, 1));
  const tail = text.slice(edge(text, budget, -1));
  return head + marker(total - utf8Bytes(head) - utf8Bytes(tail)) + tail;
}

/** 从头（1）或从尾（-1）取不超过 budget 字节的最长一段，返回它的边界下标。不拆开代理对。 */
function edge(text: string, budget: number, dir: 1 | -1): number {
  let bytes = 0;
  let i = dir === 1 ? 0 : text.length;
  while (dir === 1 ? i < text.length : i > 0) {
    const c = text.charCodeAt(dir === 1 ? i : i - 1);
    const pair = dir === 1 ? isHigh(c) && isLow(text.charCodeAt(i + 1)) : isLow(c) && isHigh(text.charCodeAt(i - 2));
    const w = pair ? 4 : width(c);
    if (bytes + w > budget) break;
    bytes += w;
    i += dir * (pair ? 2 : 1);
  }
  return i;
}

const isHigh = (c: number) => c >= 0xd800 && c < 0xdc00;
const isLow = (c: number) => c >= 0xdc00 && c < 0xe000;
const width = (c: number) => (c < 0x80 ? 1 : c < 0x800 ? 2 : 3);

export { HANDOFF_REQUEST_MAX_BYTES } from "./context.ts";
