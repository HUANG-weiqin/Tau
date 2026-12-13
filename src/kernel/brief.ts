// 换段时的简略视图（D122）。人的话从原话块没显示的条目里取，其余只看刚结束的工作段。
import { BRIEF_END, BRIEF_HEADER, LEGACY_HANDOFF_HEADER } from "./context.ts";
import { briefOf, utf8Bytes } from "./derive.ts";
import { findBuiltin, findTool } from "./tools.ts";
import type { Content, Message, PresetSnapshot, ToolCall, UserEntry } from "./types.ts";
import { isNotice, userLine } from "./users.ts";

/** 整块最多多少字节（预算的第一项）。 */
export const BRIEF_MAX_BYTES = 16 * 1024;
const LINE_MAX_BYTES = 300;
const NARRATION_MAX_BYTES = 300;
const ARG_MAX_BYTES = 100;
const THINK_MAX_BYTES = 240;
const RECENT_THINK_MAX_BYTES = 1024;
const RECENT_MAX_BYTES = 4096;
const CALLS_MAX = 3;
const HINTS_MAX = 3;

const omitLine = (n: number) => `（放不下，省略了 ${n} 行。）`;
/** 这一块里行以外的字节：前面的空行、两头的固定文字、省略行（按最长算）和这几处的换行。 */
export const BRIEF_FIXED_BYTES = utf8Bytes(`\n\n${BRIEF_HEADER}\n${omitLine(9999999999)}\n${BRIEF_END}`);

const flat = (s: string) => s.replace(/\s+/g, " ").trim();
const cut = (s: string, n: number) => (utf8Bytes(s) <= n ? s : `${briefOf(s, n - 3)}…`);
const blocks = (m: Message): readonly Content[] => (typeof m.content === "string" ? [{ type: "text", text: m.content }] : (m.content as readonly Content[]));
const textOf = (m: Message) => blocks(m).find((c) => c.type === "text")?.text ?? "";
const PRIORITY = /^\[\d+:\d+\] 用户：/;
const MAIL = /^\[\d+:\d+\] 信（/;
const REPLY = /^\[\d+:\d+\] (回复：|信（)/;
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
  const shown = calls.slice(0, text ? 1 : CALLS_MAX).map((c) => [c.name, argOf(c)].filter((x) => x !== "").join(" "));
  const more = calls.length > shown.length ? [`+${calls.length - shown.length}`] : [];
  return [think === "" ? "" : `推理：${cutMid(think, thinkMax)}`, text === "" ? "" : `助手：${cut(text, NARRATION_MAX_BYTES)}`, shown.length === 0 ? "" : `→ ${[...shown, ...more].join("; ")}`].filter((x) => x !== "").join(" ");
}

/** 工具调用参数的开头：`command`，没有就 `path`，再没有就第一个字符串值；去掉开头的 `cd <目录> && `。 */
function argOf(c: ToolCall): string {
  const a = c.arguments as Record<string, unknown>;
  const v = [a.command, a.path, ...Object.values(a)].find((x) => typeof x === "string");
  return typeof v === "string" ? cut(flat(v).replace(/^cd\s+(?:\/d\s+)?(?:"[^"]*"|'[^']*'|[^\s&]+)\s*&&\s*/, ""), ARG_MAX_BYTES) : "";
}

/** 失败保留首尾和退出码。成功回执只留新进程的编号。 */
function resultLine(call: ToolCall | undefined, m: Extract<Message, { role: "toolResult" }>, preset: PresetSnapshot): string {
  const name = call?.name ?? m.toolName;
  if (!m.isError && (findBuiltin(name) ?? findTool(preset, name))?.name !== "spawn") return "";
  const head = [m.isError ? name : "spawn", call === undefined ? "" : argOf(call)].filter((x) => x !== "").join(" ");
  if (!m.isError) {
    return `${head} → ${cut(flat(textOf(m).split(/[。\n]/, 1)[0]!), ARG_MAX_BYTES)}`;
  }
  const rows = blocks(m).flatMap((c) => (c.type === "text" ? c.text.split("\n").map(flat).filter((r) => r !== "" && !r.startsWith("注：")) : []));
  const code = /^\[退出码 -?\d+\]$/.test(rows.at(-1) ?? "") ? rows.pop() : undefined;
  const first = rows[0];
  const last = rows.at(-1);
  const body = [code, first === undefined ? undefined : cut(first, ARG_MAX_BYTES), last === undefined || last === first ? undefined : `… ${cut(last, ARG_MAX_BYTES)}`].filter((x) => x !== undefined).join(" ");
  return `✗ ${head}${body === "" ? "" : `：${body}`}`;
}

/** 信和用户消息按原顺序和本段的助手、工具行合并。段尾带过去的消息不在 end 以内。 */
export function briefLines(seg: readonly Message[], end: number, seq: number, preset: PresetSnapshot, budget: number, hidden: readonly UserEntry[] = []): string[] {
  const lines: string[] = [];
  let calls: ToolCall[] = [];
  let k = 0;
  const add = (i: number, body: string, max = LINE_MAX_BYTES) => lines.push(cut(`[${seq}:${i}] ${flat(body)}`, max));
  // 旧段不抄渲染过的文字。例外：D116 以前没有 tau.users，只有旧简略视图里还留着人的话。
  const first = seg[0];
  if (seq > 1 && first?.role === "user" && first.tau?.handoff && first.tau.brief && textOf(first).startsWith(LEGACY_HANDOFF_HEADER)) {
    for (const l of textOf(first).slice(...first.tau.brief).split("\n")) if (PRIORITY.test(l) || MAIL.test(l)) lines.push(cut(l, LINE_MAX_BYTES));
  }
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
  let h = 0;
  for (let i = 0; i < end; i++) {
    while (h < hidden.length) {
      const e = hidden[h]!;
      if (e.seg === seq && e.i > i) break;
      h++;
      if (e.from === undefined || e.seg === seq) lines.push(cut(flat(userLine(e)), LINE_MAX_BYTES));
    }
    const m = seg[i]!;
    if (m.role === "assistant") {
      calls = m.content.filter((c): c is ToolCall => c.type === "toolCall");
      k = 0;
      if (calls.length === 0) {
        const text = flat(m.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join(" "));
        if (text !== "") add(i, `回复：${text}`);
        continue;
      }
      // 结果按位置配对。失败有自己的行；成功的库外工具只引调用的位置，history_dump 里才找得到。
      const shown = calls.filter((c, j) => {
        const r = seg[i + 1 + j];
        if (r?.role === "toolResult" && r.isError) return false;
        const spec = findBuiltin(c.name) ?? findTool(preset, c.name);
        if (spec?.inStore) return spec.name === "post" || spec.name === "stop_process";
        return spec?.name !== "read" && spec?.name !== "job_wait";
      });
      const body = assistantBody(m, shown, recent.has(i) ? RECENT_THINK_MAX_BYTES : THINK_MAX_BYTES);
      if (body !== "") add(i, body, Infinity);
    } else if (m.role === "toolResult") {
      const line = resultLine(calls[k++], m, preset);
      if (line !== "") add(i, line);
    } else if (!m.tau?.near && !m.tau?.handoff) {
      const text = textOf(m);
      for (const { n } of m.tau?.jobs ?? []) {
        const head = text.split("\n").find((l) => l.startsWith(`（任务 ${n} `));
        if (head !== undefined) add(i, head);
      }
      const spans = m.tau?.letters.flatMap((l) => l.at ? [l.at] : []) ?? [];
      for (const body of spans.length ? spans.map(([a, b]) => text.slice(a, b)) : [text]) {
        if (isNotice(body)) add(i, body.replace(/^([^\n]*)\nlog：[^\n]*/, "$1"));
      }
    }
  }
  // 检索线索不拿来填满预算。即使同一类有上百行，也只带最近几条。
  let actions = 0, mail = 0, spawns = 0;
  const kept = lines.reverse().filter((l) => {
    if (/^\[\d+:\d+\] → /.test(l)) return ++actions <= HINTS_MAX;
    if (MAIL.test(l)) return ++mail <= HINTS_MAX;
    if (/^\[\d+:\d+\] spawn /.test(l)) return ++spawns <= HINTS_MAX;
    return true;
  });
  return kept.reverse();
}

/**
 * 从新到旧取三遍，跳过放不下的行：第一遍只取用户摘录，总量不超过预算的一半；第二遍取回复和来信，到四分之三；第三遍从没取的行里取（含前两遍没放下的），到满。按原顺序写成一块，从 `BRIEF_HEADER` 到 `BRIEF_END`。
 * `budget` 是行的预算：整块的预算减去 `BRIEF_FIXED_BYTES`。一行都放不下时返回空串。
 */
export function briefBlock(lines: readonly string[], budget: number): string {
  const take = new Set<number>();
  let used = 0;
  for (const [pick, cap] of [[PRIORITY, Math.floor(budget / 2)], [REPLY, Math.floor((budget * 3) / 4)], [/^/, budget]] as const) {
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!;
      if (take.has(i) || !pick.test(line)) continue;
      const cost = utf8Bytes(line) + 1;
      if (used + cost > cap) continue;
      used += cost;
      take.add(i);
    }
  }
  if (take.size === 0) return "";
  const omitted = lines.length - take.size;
  return [BRIEF_HEADER, ...(omitted > 0 ? [omitLine(omitted)] : []), ...lines.filter((_, i) => take.has(i)), BRIEF_END].join("\n");
}
