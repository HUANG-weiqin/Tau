// 旧段的简略视图（D103、D114）：把刚结束的一段渲染成行：助手消息一行（明文来源的推理、文字、调用；加密来源的思考不写，D115），成功的库外工具结果不出行。纯函数，规格见 .knowledge/kb-kernel.md。
import { BRIEF_END, BRIEF_HEADER, CARRY_HEADER, LEGACY_HANDOFF_HEADER } from "./context.ts";
import { briefOf, utf8Bytes } from "./derive.ts";
import { findBuiltin, findTool } from "./tools.ts";
import type { Content, Message, PresetSnapshot, ToolCall } from "./types.ts";

/** 整块最多多少字节（预算的第一项）。 */
export const BRIEF_MAX_BYTES = 16 * 1024;
const LINE_MAX_BYTES = 300;
const NARRATION_MAX_BYTES = 120;
const ARG_MAX_BYTES = 100;
const THINK_MAX_BYTES = 240;
const RECENT_THINK_MAX_BYTES = 1024;
const RECENT_MAX_BYTES = 4096;
const CALLS_MAX = 3;

const omitLine = (n: number) => `（放不下，省略了 ${n} 行。）`;
/** 这一块里行以外的字节：前面的空行、两头的固定文字、省略行（按最长算）和这几处的换行。 */
export const BRIEF_FIXED_BYTES = utf8Bytes(`\n\n${BRIEF_HEADER}\n${omitLine(9999999999)}\n${BRIEF_END}`);

const flat = (s: string) => s.replace(/\s+/g, " ").trim();
const cut = (s: string, n: number) => (utf8Bytes(s) <= n ? s : `${briefOf(s, n - 3)}…`);
const blocks = (m: Message): readonly Content[] => (typeof m.content === "string" ? [{ type: "text", text: m.content }] : (m.content as readonly Content[]));
const textOf = (m: Message) => blocks(m).find((c) => c.type === "text")?.text ?? "";
/** 取法三遍认的行：信、用户消息和交接说明；回复；其余。旧行也靠行首认。 */
const PRIORITY = /^\[\d+:\d+\] (用户：|信（|交接说明：)/;
const REPLY = /^\[\d+:\d+\] 回复：/;
/** 后台任务的信：第一行是它，第二行是 `log：` 路径。只为库里的旧段：D117 以后的通知靠 `tau.jobs` 认。 */
const BG_DONE = /^\[后台任务 [0-9a-f]{6}\] 退出码 -?\d+$/;
/** 后台任务的退出通知：不算人的话。 */
export const isNotice = (body: string): boolean => BG_DONE.test(body.split("\n", 1)[0]!);
/** 人的话的行不写原文，原文在新段第一条的用户原话块里（D116）。 */
const SEE_ABOVE = "（原文见上）";
type Assistant = Extract<Message, { role: "assistant" }>;

/** 超长时取开头一半和结尾一半，中间写 ` … `。 */
function cutMid(s: string, n: number): string {
  if (utf8Bytes(s) <= n) return s;
  const half = Math.floor((n - 5) / 2);
  return `${briefOf(s, half)} … ${[...briefOf([...s].reverse().join(""), half)].reverse().join("")}`;
}

/** 明文思考（D115）：`api` 是 `openai-completions`，签名是 `reasoning_content` 或 `reasoning`，模型 ID 不像 claude、anthropic、gemini；其余一律当加密来源（原因见 D115）。extras/tools/history.ts 有同样的一份，改时一起改；升级 pi-ai 时核对签名的填法（kb-executor）。 */
const isPlainThinking = (m: Assistant, c: Extract<Assistant["content"][number], { type: "thinking" }>): boolean => m.api === "openai-completions" && c.redacted !== true && (c.thinkingSignature === "reasoning_content" || c.thinkingSignature === "reasoning") && !/claude|anthropic|gemini/i.test(m.model);

/** 助手消息里的明文思考，空白合成一个空格。 */
const thinkOf = (m: Assistant): string => flat(m.content.flatMap((c) => (c.type === "thinking" && isPlainThinking(m, c) ? [c.thinking] : [])).join(" "));

/** 带调用的助手消息的一行（不含位置）：思考（最多 `thinkMax` 字节）、文字、调用。 */
function assistantBody(m: Assistant, calls: ToolCall[], thinkMax: number): string {
  const think = thinkOf(m);
  const text = flat(m.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join(" "));
  const shown = calls.slice(0, CALLS_MAX).map((c) => [c.name, argOf(c)].filter((x) => x !== "").join(" "));
  const more = calls.length > CALLS_MAX ? [`+${calls.length - CALLS_MAX}`] : [];
  return [think === "" ? "" : `推理：${cutMid(think, thinkMax)}`, text === "" ? "" : `助手：${cut(text, NARRATION_MAX_BYTES)}`, `→ ${[...shown, ...more].join("; ")}`].filter((x) => x !== "").join(" ");
}

/** 工具调用参数的开头：`command`，没有就 `path`，再没有就第一个字符串值；去掉开头的 `cd <目录> && `。 */
function argOf(c: ToolCall): string {
  const a = c.arguments as Record<string, unknown>;
  const v = [a.command, a.path, ...Object.values(a)].find((x) => typeof x === "string");
  return typeof v === "string" ? cut(flat(v).replace(/^cd\s+(?:\/d\s+)?(?:"[^"]*"|'[^']*'|[^\s&]+)\s*&&\s*/, ""), ARG_MAX_BYTES) : "";
}

/** 一个工具结果的一行（不含位置）；成功的库外工具没有行，返回空串。 */
function resultLine(call: ToolCall | undefined, m: Extract<Message, { role: "toolResult" }>, preset: PresetSnapshot): string {
  const rows = blocks(m).flatMap((c) => (c.type === "text" ? c.text.split("\n").map(flat).filter((r) => r !== "" && !r.startsWith("注：")) : []));
  const name = call?.name ?? m.toolName;
  const head = [name, call === undefined ? "" : argOf(call)].filter((x) => x !== "").join(" ");
  if (!m.isError) return (findBuiltin(name) ?? findTool(preset, name))?.inStore !== true ? "" : rows[0] !== undefined ? `${head} → ${cut(rows[0], ARG_MAX_BYTES)}` : head;
  const code = /^\[退出码 \d+\]$/.test(rows.at(-1) ?? "") ? rows.pop() : undefined;
  const first = rows[0];
  const last = rows.at(-1);
  const body = [code, first === undefined ? undefined : cut(first, ARG_MAX_BYTES), last === undefined || last === first ? undefined : `… ${cut(last, ARG_MAX_BYTES)}`].filter((x) => x !== undefined).join(" ");
  return `✗ ${head}${body === "" ? "" : `：${body}`}`;
}

/**
 * 第 0 到 `end` 条消息（`seq` 是它们所在的段号）渲染成行，旧的在前，和旧行被省略的行数。
 * 第 0 条是上一次换段写的：旧行（第 1 段里不带，只可能是 fork 复制来的）原样排在前面，说明和带过来的信各一行。
 * 工具结果按位置和调用配对，不按 ID。
 */
export function briefLines(seg: readonly Message[], end: number, seq: number, preset: PresetSnapshot, budget: number, shown?: ReadonlySet<string>): { lines: string[]; omitted: number } {
  const lines: string[] = [];
  let omitted = 0;
  let calls: ToolCall[] = [];
  let k = 0;
  const add = (i: number, body: string, max = LINE_MAX_BYTES) => lines.push(cut(`[${seq}:${i}] ${flat(body)}`, max));
  // 最近的思考：从最后一条带调用的助手消息往前，每条记思考按 RECENT_THINK_MAX_BYTES 截时整行的字节数，累计不超过 min(RECENT_MAX_BYTES, 预算 ÷ 4)，第一条放不下就停。
  const recent = new Set<number>();
  for (let i = end - 1, sum = 0; i >= 0; i--) {
    const m = seg[i]!;
    const cs = m.role === "assistant" ? m.content.filter((c): c is ToolCall => c.type === "toolCall") : [];
    if (m.role !== "assistant" || cs.length === 0 || thinkOf(m) === "") continue;
    const cost = utf8Bytes(`[${seq}:${i}] ${assistantBody(m, cs, RECENT_THINK_MAX_BYTES)}`) + 1;
    if (sum + cost > Math.min(RECENT_MAX_BYTES, Math.floor(budget / 4))) break;
    sum += cost;
    recent.add(i);
  }
  // 用户和信的行写“（原文见上）”；后台任务的信照旧，去掉 log 那一行。`shown` 是真的渲染进原话块的 `段号:序号`，不在里面的人的话照 D114 写摘录；不传就当都在。
  const human = (i: number, prefix: string, body: string): void => void add(i, isNotice(body) ? body.replace(/^([^\n]*)\nlog：[^\n]*/, "$1") : prefix + (shown === undefined || shown.has(`${seq}:${i}`) ? SEE_ABOVE : body));
  for (let i = 0; i < end; i++) {
    const m = seg[i]!;
    if (m.role === "assistant") {
      calls = m.content.filter((c): c is ToolCall => c.type === "toolCall");
      k = 0;
      const text = flat(m.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join(" "));
      if (calls.length === 0) {
        if (text !== "") add(i, `回复：${text}`);
        continue;
      }
      add(i, assistantBody(m, calls, recent.has(i) ? RECENT_THINK_MAX_BYTES : THINK_MAX_BYTES), Infinity);
    } else if (m.role === "toolResult") {
      const line = resultLine(calls[k++], m, preset);
      if (line !== "") add(i, line);
    } else {
      if (m.tau?.near === true) continue;
      const text = textOf(m);
      if (m.tau?.jobs !== undefined && m.tau.handoff !== true) {
        // 任务通知（D117）：不是人的话，每个只写括号那一行。
        for (const { n } of m.tau.jobs) {
          const head = text.split("\n").find((l) => l.startsWith(`（任务 ${n} `));
          if (head !== undefined) add(i, head);
        }
        continue;
      }
      const letters = (m.tau?.letters ?? []).filter((l) => l.at !== undefined);
      const note = m.tau?.note;
      if (m.tau?.handoff === true && note === undefined && !text.startsWith(LEGACY_HANDOFF_HEADER)) {
        // 新格式的第一条被 clip 截过，位置丢了：只留开头一行。
        add(i, `交接说明：${text}`);
      } else if (m.tau?.handoff === true) {
        const brief = m.tau.brief;
        if (brief !== undefined && seq > 1) {
          for (const l of text.slice(brief[0], brief[1]).split("\n")) {
            if (/^\[\d+:\d+\] 思考：/.test(l)) omitted++; // 升级前写的，来源不明，整行丢掉；“推理：”照带（D115）
            else if (l.startsWith("[")) lines.push(cut(l, LINE_MAX_BYTES));
            else omitted += Number(/省略了 (\d+) 行/.exec(l)?.[1] ?? 0);
          }
        }
        if (note !== undefined) add(i, `交接说明：${text.slice(note[0], note[1])}`);
        else {
          // D116 以前的第一条：说明在开头之后，到简略视图或带过来的信之前。
          const carry = text.indexOf(`\n\n${CARRY_HEADER}`, LEGACY_HANDOFF_HEADER.length);
          add(i, `交接说明：${text.slice(LEGACY_HANDOFF_HEADER.length, brief === undefined ? (carry < 0 ? text.length : carry) : brief[0] - 2)}`);
        }
      } else if (letters.length === 0) {
        human(i, "用户：", blocks(m).map((c) => (c.type === "text" ? c.text : "[图片]")).join(" "));
      }
      const image = blocks(m).some((c) => c.type === "image");
      for (const l of letters) {
        const body = text.slice(l.at![0], l.at![1]) || (image ? "[图片]" : "");
        human(i, l.from.kind === "user" ? "用户：" : `信（来自 ${l.from.id}）：`, body);
      }
    }
  }
  return { lines, omitted };
}

/**
 * 从新到旧取三遍，放不下就停：第一遍只取信、用户消息和交接说明，总量不超过预算的一半；第二遍取回复，到四分之三；第三遍从没取的行里取（含前两遍没放下的），到满。按原顺序写成一块，从 `BRIEF_HEADER` 到 `BRIEF_END`。
 * `budget` 是行的预算：整块的预算减去 `BRIEF_FIXED_BYTES`。一行都放不下时返回空串。
 */
export function briefBlock(all: { lines: string[]; omitted: number }, budget: number): string {
  const take = new Set<number>();
  let used = 0;
  for (const [pick, cap] of [[PRIORITY, Math.floor(budget / 2)], [REPLY, Math.floor((budget * 3) / 4)], [/^/, budget]] as const) {
    for (let i = all.lines.length - 1; i >= 0; i--) {
      const line = all.lines[i]!;
      if (take.has(i) || !pick.test(line)) continue;
      const cost = utf8Bytes(line) + 1;
      if (used + cost > cap) break;
      used += cost;
      take.add(i);
    }
  }
  if (take.size === 0) return "";
  const omitted = all.omitted + all.lines.length - take.size;
  return [BRIEF_HEADER, ...(omitted > 0 ? [omitLine(omitted)] : []), ...all.lines.filter((_, i) => take.has(i)), BRIEF_END].join("\n");
}
