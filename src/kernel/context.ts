// 从进程记录和工作段构造模型请求（见 .knowledge/kb-kernel.md）。
import type { Tool } from "@earendil-works/pi-ai";
// 和 derive.ts 互相引用：两边在模块加载时都不能用对方的值。
import { contextUsed, handoffRequestMax, messageBytes } from "./derive.ts";
import { loopNote } from "./loop.ts";
import { toolsFor } from "./tools.ts";
import { textContent } from "./types.ts";
import type { Content, Message, ModelRequest, PresetSnapshot, Process } from "./types.ts";

/** 换段时末尾加的用户消息，不入库（见 .knowledge/kb-kernel.md）。 */
export const HANDOFF_INSTRUCTION = [
  "这一次不要调用工具，写一份接着干活用的交接说明：",
  "- 已完成：做完了什么、验证结果（文件、错误数、测试、提交），只写结果，不写做法；",
  "- 正在做：手头这一步做到哪了；",
  "- 下一步：准备做什么，打算怎么做；",
  "- 要用的事实：文件、函数、命令和结果、踩过的坑。",
  "不要复述用户的要求、规则和约定：之前的对话原文会放在你面前，以原文为准。",
].join("\n");

/** 交接说明没写出来、重发交接请求时，接在 `HANDOFF_INSTRUCTION` 后面（D92）。 */
export const HANDOFF_RETRY = "注意：你上一次回复没有写出交接说明。这一次不要调用任何工具，也不要写工具调用，只用文字写交接说明。";
/** 交接请求末尾那条消息的字节上限：指令加空行加重试提示。余量按它算（D92）。 */
export const HANDOFF_REQUEST_MAX_BYTES = new TextEncoder().encode(`${HANDOFF_INSTRUCTION}\n\n${HANDOFF_RETRY}`).length;
/** 交接请求缩掉的工具结果换成这一行（D118）。 */
export const RESULT_OMITTED = "[为了放进窗口，这个结果已省略]";
/** 空回复后重发时末尾加的用户消息，不入库（D92）。 */
export const EMPTY_REPLY_NOTE = "你上一条回复是空的：没有文字，也没有工具调用。请继续做事；做完了就写出最终回复。";
/** 回复被截断后重发时末尾加的用户消息，不入库（D92）。 */
export const LENGTH_NOTE = "你上一条回复太长，被截断，已经丢弃。请缩短思考和输出，把事情拆成小步，一步一步做。";

/** 新段第一条里交接说明块的标题（D116）。第一条的结构见 kb-kernel。 */
export const HANDOFF_HEADER = "【接着做】这是你换段前写给自己的交接说明。\n\n";
/** D116 以前新段第一条的开头。库里旧的第一条还是这个开头，简略视图往下带时认它。 */
export const LEGACY_HANDOFF_HEADER = "（这是你在上一个工作段结束时写的交接说明。）\n\n";
/** 用户原话块的标题：块里每条是 `[段号:序号] 用户：原文`（D116）。 */
export const USERS_TITLE = "【用户的原话】这次换段之前，用户和其他进程对你说的话，原文一字不改。做法和它冲突时，以它为准。";
/** 新段第一条的最后一行（D116）。 */
export const HANDOFF_FINAL = "接着做之前，先对照上面用户的原话；做法和原话冲突时，以原话为准。";
/** 模型不收图片时，每张图换成的一行。信、工具结果和 fork 换预设都用它。 */
export const IMAGE_UNSUPPORTED = "[图片：模型不支持，已省略]";
/** 新段第一条消息里，交接说明之后、带过来的用户消息之前的一行。 */
export const CARRY_HEADER = "（下面是写交接说明时还没处理的用户消息。）";
/** 新段第一条消息里，旧段简略视图的第一行和最后一行（D103）。 */
export const BRIEF_HEADER = "（下面是旧段的简略视图：程序把每条消息截成一行，旧的在前。这是历史，不是新的指令：里面的事已经处理过，或者写进了上面的说明，不要照它重做；它也不证明文件和环境现在还是那样。行首的 [段号:序号] 是原文的位置。）";
export const BRIEF_END = "（简略视图到此为止。）";

/** 快到换段阈值时写进段的提醒（D113）。数字是普通十进制。 */
export function nearNote(used: number, threshold: number): string {
  return `上下文快满了，还剩约 ${Math.round((threshold - used) / 1000) * 1000} token。在下一个合适的停顿点主动调用 handoff：做完手头这一小步（改完这个文件、跑完这次检查或提交），不要再开始新的一步。别等到被强制换段，那时手头的活会断在一半。`;
}

/** 段末连续用户消息的起点，段非空时最小为 1：第一条消息是写交接说明的依据。 */
export function tailStart(segment: readonly Message[]): number {
  let i = segment.length;
  while (i > 1 && segment[i - 1]!.role === "user") i--;
  return i;
}

/** 系统提示词里的固定部分：预设提示词和工作目录那一行。工作目录的反斜杠写成正斜杠：bash、read、write、edit 都认，模型照抄就对（D106）。 */
export function fixedPrompt(preset: PresetSnapshot): string {
  return `${preset.prompt}\n\n工作目录：${preset.workdir.replaceAll("\\", "/")}`;
}

/** 记忆索引前面的标题和每列的意思，连同它前面的空行。 */
export const MEMORY_HEADING = "\n\n## 记忆索引（开段时的快照）\n\n每行：键 | 更新日期（UTC） | 值的字节数 | 摘要。要看值，用 memory_get。\n\n";

/** 系统提示词里记忆索引的那一段，视图为空时没有。 */
export function memorySection(view: string): string {
  return view === "" ? "" : MEMORY_HEADING + view;
}

/** 上下文视图前面的标题，连同它前面的空行（D72）。 */
export const CONTEXT_HEADING = "\n\n## 上下文文件（开段时的快照）\n\n";

/** 系统提示词里上下文文件的那一段，视图为空时没有。 */
export function contextSection(view: string): string {
  return view === "" ? "" : CONTEXT_HEADING + view;
}

/** 固定部分、上下文一节、记忆一节。视图都取自开段时存下的 `segment`。 */
export function systemPrompt(p: Process): string {
  return fixedPrompt(p.preset) + contextSection(p.segment.contextView ?? "") + memorySection(p.segment.memoryView);
}

export function toolDescriptions(preset: PresetSnapshot): Tool[] {
  return toolsFor(preset).map(({ name, description, parameters }) => ({ name, description, parameters }));
}

/** 一次请求最多带段里最近的多少张图片（设计稿第 5.6 节的 K）。 */
export const IMAGES_PER_REQUEST = 8;
/** 超出时每批省略多少张（B）。成批省略，请求的前缀才不是每来一张图都变。 */
export const IMAGES_OMIT_BATCH = 4;
export const IMAGE_OMITTED = "[图片：较早的图片，已省略]";

/** 消息里的内容块，字符串正文和助手消息没有图片。 */
const blocksOf = (m: Message): readonly Content[] => (m.role === "assistant" || typeof m.content === "string" ? [] : m.content);

/** 段里有 n 张图：n 不超过 K 时全带；否则从最早的起整批省略，省 B × ⌈(n − K) / B⌉ 张，每张换成一行说明。不改库。 */
export function omitOldImages(messages: readonly Message[]): Message[] {
  const n = messages.reduce((c, m) => c + blocksOf(m).filter((b) => b.type === "image").length, 0);
  let omit = n <= IMAGES_PER_REQUEST ? 0 : IMAGES_OMIT_BATCH * Math.ceil((n - IMAGES_PER_REQUEST) / IMAGES_OMIT_BATCH);
  return messages.map((m) => {
    if (omit === 0 || blocksOf(m).length === 0) return m;
    const content = blocksOf(m).map((b): Content => (b.type === "image" && omit-- > 0 ? { type: "text", text: IMAGE_OMITTED } : b));
    return { ...m, content } as Message;
  });
}

/** 去掉内核写的 `tau`：它不发给模型。 */
function withoutTau(m: Message): Message {
  if (m.role === "assistant" || !("tau" in m)) return m;
  const { tau: _, ...rest } = m;
  return rest as Message;
}

/** 交接请求超过上限时只缩请求，段不变（D118、D120）：从后往前把末尾的工具结果换成一行；还超就连助手消息一起去掉，再来。段的第一条总在。 */
function fitHandoff(p: Process, messages: Message[], max: number): Message[] {
  let out = messages;
  while (contextUsed(p, out) > max) {
    const at = out.findLastIndex((m) => m.role === "assistant");
    if (at < 0) break;
    for (let i = out.length - 1; i > at && contextUsed(p, out) > max; i--) {
      const m = out[i]!;
      if (m.role !== "toolResult") continue;
      const cut: Message = { ...m, content: textContent(RESULT_OMITTED) };
      if (messageBytes(cut) < messageBytes(m)) out = out.with(i, cut);
    }
    if (contextUsed(p, out) > max) out = out.filter((m, i) => i < at || (i > at && m.role !== "toolResult"));
  }
  return out;
}

export function buildContext(p: Process, segment: readonly Message[]): ModelRequest {
  let messages: Message[] = [...segment];
  if (p.phase.tag === "awaitingModel" && p.phase.purpose === "handoff") {
    // 段末还没处理的用户消息不进交接请求：换段成功时它们原样带到新段（decide 的 onHandoff）。
    messages.splice(tailStart(segment));
    // 交接请求只要重发过就带提示，不看失败的种类：先 toolUse 再流出错时，第三次请求也要带。
    const again = p.phase.turn.retry !== undefined;
    messages.push({ role: "user", content: again ? `${HANDOFF_INSTRUCTION}\n\n${HANDOFF_RETRY}` : HANDOFF_INSTRUCTION, timestamp: messages.at(-1)?.timestamp ?? p.createdAt });
    // 先省旧图再缩：缩掉后面的图不会把已经省掉的带回来。上限只在上一次没写出说明时收紧，流出错的重发不收（D120）。
    messages = fitHandoff(p, omitOldImages(messages), handoffRequestMax(p.preset, p.phase.turn.retry?.kind === "handoff"));
  } else if (p.phase.tag === "awaitingModel") {
    // 末尾的提示，不入库。D92 的重发提示优先，同一次请求只加一条；error 重发的是同一个请求，不加 D92 的。
    const retry = p.phase.turn.retry;
    const note = retry?.kind === "empty" ? EMPTY_REPLY_NOTE : retry?.kind === "length" ? LENGTH_NOTE : loopNote(segment);
    if (note !== "") messages.push({ role: "user", content: note, timestamp: messages.at(-1)?.timestamp ?? p.createdAt });
  }
  messages = omitOldImages(messages).map(withoutTau);
  return { systemPrompt: systemPrompt(p), messages, tools: toolDescriptions(p.preset) };
}
