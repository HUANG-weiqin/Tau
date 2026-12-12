// 库内副作用：记忆工具、`self`、`handoff` 和 `post`、`spawn`、`stop_process`，在处理输入的事务里执行，恰好一次（见 .knowledge/kb-store.md、kb-memory.md；设计稿第 5.3、9 节）。
// 永不抛错：抛错会让事务回滚，这条输入留在信箱队头，所有进程都卡住。所有失败都是 isError 的结果。
import { createHash } from "node:crypto";
import { start } from "../kernel/decide.ts";
import { briefOf, endedText, HOPS_MAX, startError } from "../kernel/derive.ts";
import { observe } from "../kernel/observe.ts";
import { findBuiltin, MEMORY_KEY_MAX_BYTES, MEMORY_VALUE_MAX_BYTES, MEMORY_VIEW_MAX_BYTES, memoryNs } from "../kernel/tools.ts";
import { textContent, unreachable } from "../kernel/types.ts";
import { utcDate } from "../memory/kv.ts";
import { fixArgs, noted } from "../kernel/args.ts";
import { rewrite } from "../tools/files.ts";
import type { DatabaseSync } from "node:sqlite";
import type { PhaseView, Projection } from "../kernel/observe.ts";
import type { DeclaredCall, Env, Input, Instant, Memory, Message, PresetSnapshot, Process, ProcessId, ToolCall, ToolResultContent, Versioned } from "../kernel/types.ts";
import { readContextView } from "./context-files.ts";
import { loadProcess, loadProcesses, putMail } from "./db.ts";

/** 读预设的函数，由服务传进来；测试传假的。`workdir` 顶掉预设文件里的工作目录，`opts.memory` 改记忆库（`null` 卸下），`opts.fallbackWorkdir` 是文件里没写工作目录时用的。读不出时抛出，原因是错误信息。 */
export type ReadPreset = (id: string, workdir?: string, opts?: { memory?: string | null; fallbackWorkdir?: string }) => PresetSnapshot;

const noPresets: ReadPreset = (id) => {
  throw new Error(`找不到预设：${id}`);
};

/** 一个进程的 `Env`：记忆视图按它挂的记忆库算（D112），没有记忆库时是空串。 */
export function envFor(memory: Memory, preset: PresetSnapshot, now: Instant): Env {
  const ns = memoryNs(preset);
  return { now, memoryView: ns === undefined ? "" : memory.view(ns) };
}

/**
 * 可能被采用的那份快照的开段视图（`Env.fresh`，D71、D72）：记忆视图，加读上下文文件。只在两种输入上算，别的输入返回 undefined：`reconfigure`（给它带的新快照算），
 * 和接受交接的那条模型结果（旧记录有 `next` 就给 `next` 算，没有就给 `preset` 算：上下文视图每次换段重读）。`envFor` 每条输入都跑，读文件不能放在里面。
 */
export function freshFor(memory: Memory, old: Process, input: Input, now: Instant): Env["fresh"] {
  const preset = input.kind === "reconfigure" ? input.preset : input.kind === "modelResult" && input.n === old.lastEffect && input.outcome.status === "ok" && old.phase.tag === "awaitingModel" && old.phase.purpose === "handoff" ? (old.next ?? old.preset) : undefined;
  return preset && { memoryView: envFor(memory, preset, now).memoryView, contextView: readContextView(preset) };
}

/** `spawn` 的新进程 ID：父进程 ID、这次调用的副作用编号、尝试次数的 sha256 的前 8 个十六进制字符。 */
export function spawnId(parent: ProcessId, n: number, attempt: number): ProcessId {
  return createHash("sha256").update(`${parent}\n${n}\n${attempt}`).digest("hex").slice(0, 8);
}

/** `notes` 是调用方已有的说明（工具名改了写法）；参数整理和记忆分支的说明接在后面，一起接在结果末尾（D109）。 */
export function runInStore(db: DatabaseSync, memory: Memory, p: Process, segment: readonly Message[], call: ToolCall, now: Instant, readPreset: ReadPreset = noPresets, notes: readonly string[] = []): ToolResultContent {
  // 参数来自模型：先整理和检查（kernel/args.ts），之后类型都对、必填都在、没有多余的；记忆工具的 brief、version 例外，由下面的分支处理。
  const fixed = fixArgs(findBuiltin(call.name) ?? { name: call.name, parameters: {} }, call, true);
  if ("error" in fixed) return fail(fixed.error);
  const all = [...notes, ...fixed.notes];
  return noted(run(db, memory, p, segment, call.name, fixed.args, now, readPreset, all), all);
}

function run(db: DatabaseSync, memory: Memory, p: Process, segment: readonly Message[], name: string, args: Record<string, unknown>, now: Instant, readPreset: ReadPreset, notes: string[]): ToolResultContent {
  const { key, value, brief, version } = args as { key: string; value: string; brief?: string; version?: unknown };
  // 记忆工具的命名空间：挂载的库优先；没有记忆库的进程按 D64 用预设 ID（声明的动作不看预设有没有 memory）。
  const ns = memoryNs(p.preset) ?? p.preset.id;
  switch (name) {
    case "self":
      return ok(formatSelf(observe(p, segment, loadProcesses(db), now)));
    case "handoff":
      // 换段由 `decide` 在安全点发起：它看这个结果不是错误。
      return ok("将在这批工具结果之后换段。");
    case "post": {
      const { to, text, reply } = args as { to: string; text: string; reply?: boolean };
      if (to === p.id) return fail(`不能给自己寄信（${p.id} 是你自己）。${selfPost(p)}`);
      if (!loadProcess(db, to)) return noProcess(to, p.parent);
      const hops = nextHops(p);
      if (hops > HOPS_MAX) return hopsFail();
      putMail(db, to, { kind: "letter", letter: { from: sender(p), content: textContent(text), hops, ...(reply === true ? { replyTo: p.id } : {}) } });
      return ok(`已寄给 ${to}。${reply === true ? POST_REPLY : ""}`);
    }
    case "spawn": {
      const { preset, text, workdir, memory: memArg } = args as { preset: string; text: string; workdir?: string; memory?: string };
      const hops = nextHops(p);
      if (hops > HOPS_MAX) return hopsFail();
      // workdir 只换写法（~、/c/x、错写法），不按工作目录解析：相对路径、/tmp 这类仍交给读预设拒绝。空串当没写。
      const wd = workdir === undefined || workdir.trim() === "" ? undefined : rewrite(workdir).path;
      if (wd !== undefined && wd !== workdir) notes.push(`参数 workdir ${JSON.stringify(workdir)} 当作 ${wd}`);
      // memory：不写按预设默认；空串是卸下记忆。首尾空白按 D109 的惯例换掉并说一句。
      const trimmed = memArg?.trim();
      if (trimmed !== undefined && trimmed !== "" && trimmed !== memArg) notes.push(`参数 memory ${JSON.stringify(memArg)} 当作 ${trimmed}`);
      const mem = trimmed === undefined ? undefined : trimmed === "" ? null : trimmed;
      let snapshot: PresetSnapshot;
      try {
        snapshot = readPreset(preset, wd, { fallbackWorkdir: p.preset.workdir, ...(mem === undefined ? {} : { memory: mem }) });
      } catch (e) {
        return fail(`预设 ${preset} 读不出：${e instanceof Error ? e.message : String(e)}。${SPAWN_AGAIN}`);
      }
      const tooBig = startError(snapshot);
      if (tooBig !== null) return fail(`${tooBig}。${SPAWN_AGAIN}`);
      let attempt = 0;
      let id = spawnId(p.id, p.lastEffect, attempt);
      while (loadProcess(db, id)) id = spawnId(p.id, p.lastEffect, ++attempt);
      // 不调用 startProcess：事务不能嵌套。
      const child: Process = { ...start(id, snapshot, envFor(memory, snapshot, now), readContextView(snapshot)), parent: p.id };
      db.prepare("INSERT INTO processes (id, state_json) VALUES (?, ?)").run(id, JSON.stringify(child));
      putMail(db, id, { kind: "letter", letter: { from: sender(p), content: textContent(text), hops, replyTo: p.id } });
      return ok(`已建进程 ${id}，预设 ${preset}。${SPAWN_REPLY}`);
    }
    case "stop_process": {
      const { process: target } = args as { process: string };
      if (target === p.id) return fail("不能停止自己。要结束这一轮，直接回复，不再调用工具。");
      if (!loadProcess(db, target)) return noProcess(target);
      putMail(db, target, { kind: "stop" });
      return ok(`已给 ${target} 发出停止。`);
    }
    case "memory_get": {
      const cur = memory.get(ns, key);
      return ok(cur ? show(key, cur) : `键 ${key} 不存在。`);
    }
    case "memory_set": {
      // version 只在键存在时看，只认正整数：0 和负数（D86）、新键带的（D107）、不是整数的都当没带。没给 brief：新键用值的开头，已有的键摘要不变（D109）。
      const cur = memory.get(ns, key);
      const r = memory.set(ns, key, { value, brief: brief ?? cur?.brief ?? briefOf(value), now }, cur && isInt(version) && version > 0 ? version : null);
      if (!r.ok) return "over" in r ? { content: textContent("超出上限，没有写入：" + overText(r.over, r.bytes)), isError: true } : conflict(key, r.current, r.current ? override(r.current.version) : "");
      if (brief === undefined) notes.push(cur ? "没给 brief，摘要不变" : "没给 brief，用值的开头当摘要");
      if (!cur && version !== undefined && !(isInt(version) && version <= 0)) notes.push(`键 ${key} 原来不存在，当新建写，没看 version`);
      return ok(`已写入 ${key}，版本 ${r.version}。`);
    }
    case "memory_edit": {
      const { old, new: replacement } = args as { old: string; new: string };
      if (old === "") return bad("old 不能为空。要在末尾加内容，old 写值的最后一行（不带结尾的换行；这一行不唯一就多带前面几行），new 写这一行加上新内容；要整个改写，用 memory_set。");
      // 孤立的代理项会切开一个表情，写进库就变成替换字符。
      if (!old.isWellFormed()) return bad("old 含不完整的 Unicode 字符。");
      const cur = memory.get(ns, key);
      if (!cur) return fail(`键 ${key} 不存在。要新建，用 memory_set。`);
      // 没带、带错 version 都给现在的值和版本号，一步能照抄；写入仍带着读到的版本号（D109）。
      if (cur.version !== version) return conflict(key, cur, `要改，先确认 old 还在上面的值里，再带 version=${cur.version} 改一次。`);
      // 原样找不到时才放宽（D109）：开头照抄了 memory_get 的头（头两行，或只有摘要那行）就 old、new 各自去掉，new 去完还像头就不写；还找不到，把值看成首尾各有一个换行。都只认恰好一处。
      const cut = (s: string) => s.slice(([`${key}（版本 ${cur.version}，更新 ${utcDate(cur.updated)}）：\n`, ""].map((h) => `${h}摘要：${cur.brief}\n`).find((h) => s.length > h.length && s.startsWith(h)) ?? "").length);
      const [o, n] = cur.value.includes(old) || cut(old) === old ? [old, replacement] : [cut(old), cut(replacement)];
      if (o !== old && /^(.*（版本 \d+，更新 .*）：\n)?摘要：/.test(n)) return fail("new 开头也带着 memory_get 的头，和现在的不一样，没有写入。old、new 都只写值的正文；要改摘要，用 brief。");
      const framed = !cur.value.includes(o) && /\S/.test(o);
      // 用 split/join 换，不用 String.replace：`new` 里的 `$&`、`$1` 会被当成替换模式。
      const parts = (framed ? `\n${cur.value}\n` : cur.value).split(o);
      if (parts.length === 1) return fail(`没找到原文，没有写入。old 要从下面的值里逐字复制，包括标点、空格和换行，不要带 memory_get 的头两行。现在的值：\n${cur.value}`);
      if (parts.length > 2) return fail(`原文出现 ${parts.length - 1} 次，必须唯一，没有写入。把 old 写长一点，带上前后的字。`);
      // 读、换、写在同一个事务里，版本号也用刚读到的那个：无竞态。
      const r = memory.set(ns, key, { value: framed ? parts.join(n).replace(/^\n|\n$/g, "") : parts.join(n), brief: brief ?? cur.brief, now }, cur.version);
      if (!r.ok) return "over" in r ? { content: textContent("超出上限，没有写入：" + overText(r.over, r.bytes)), isError: true } : conflict(key, r.current);
      if (o !== old) notes.push("old 开头照抄的 memory_get 头部已去掉");
      if (framed) notes.push(`old ${parts[0] === "" ? "开头的换行值里没有，按值的开头" : "结尾的换行值里没有，按值的末尾"}对上了`);
      return ok(`已写入 ${key}，版本 ${r.version}。`);
    }
    case "memory_delete": {
      // 键本来就不存在：要它没有，它已经没有，算成功。版本号从 1 起，0 对不上任何键，所以不带、带错时拿到现在的值和版本号（D109）。
      const r = memory.delete(ns, key, isInt(version) ? version : 0);
      return r.ok ? ok(`已删除 ${key}。`) : r.current ? conflict(key, r.current, `要删，带 version=${r.current.version} 再删一次。`) : ok(`键 ${key} 本来就不存在，不用删。`);
    }
    default:
      throw new Error(`不是库内工具：${name}`);
  }
}

/** 工具定义能在结果里声明的库内动作。不含 `handoff`、`self`：它们不是“动作”，或者只在模型调用时有意义。 */
const DECLARABLE: readonly string[] = ["post", "spawn", "stop_process", "memory_get", "memory_set", "memory_edit", "memory_delete"];

/**
 * 执行工具结果声明的库内动作（D64 第 10 组），按顺序，复用 `runInStore`：发信人是这个进程，跳数、`replyTo`、`spawn` 的 ID 照常算，记忆是这个预设的库。
 * 不看预设有没有 `agents`、`memory`。第一个失败的那项什么都不写，其余写“未执行”；前面成功的不回滚。
 * 每项写成以 `[<name>] ` 开头的一段，段之间空一行，接在工具自己的最后一个文本块后面（没有文本块就新建一个，放在最前面）。任何一项失败，整条 `isError` 为 true。
 * 永不抛错。`p` 和 `segment` 是处理这条结果之前的记录和当前段。
 */
export function runDeclared(db: DatabaseSync, memory: Memory, p: Process, segment: readonly Message[], content: ToolResultContent, calls: readonly DeclaredCall[], now: Instant, readPreset: ReadPreset = noPresets): ToolResultContent {
  let failed = false;
  const parts = calls.map((c, i) => {
    if (failed) return `[${c.name}] 未执行。`;
    const r = declare(db, memory, p, segment, c, i, now, readPreset);
    failed = r.isError;
    return `[${c.name}] ${r.content.map((b) => (b.type === "text" ? b.text : "")).join("")}`;
  });
  const text = parts.join("\n\n");
  const at = content.content.findLastIndex((b) => b.type === "text");
  const blocks = [...content.content];
  const old = blocks[at];
  if (old?.type === "text") blocks[at] = { type: "text", text: `${old.text}\n\n${text}` };
  else blocks.unshift({ type: "text", text });
  return { content: blocks, isError: content.isError || failed };
}

function declare(db: DatabaseSync, memory: Memory, p: Process, segment: readonly Message[], c: DeclaredCall, i: number, now: Instant, readPreset: ReadPreset): ToolResultContent {
  if (!DECLARABLE.includes(c.name)) return fail(`不能在结果里声明这个动作。能声明的有：${DECLARABLE.join("、")}。这是工具定义写错了，再调用这个工具也一样：改它的定义，或者告诉用户。`);
  try {
    return runInStore(db, memory, p, segment, { type: "toolCall", id: `declared-${i}`, name: c.name, arguments: c.arguments as ToolCall["arguments"] }, now, readPreset);
  } catch (e) {
    return fail(`执行出错：${e instanceof Error ? e.message : String(e)}`);
  }
}

function isInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v);
}

const AFTER_REPLY = "，之后的几轮不会。";
const POST_REPLY = "它处理这封信的那一轮结束时会给你回信" + AFTER_REPLY;
const SPAWN_AGAIN = "原样再调用结果一样：换一个预设或 workdir，或者在回复里说明建不了。";
const SPAWN_REPLY = "它这一轮结束时会给你回信" + AFTER_REPLY;
const override = (version: number): string => `要覆盖，带 version=${version} 再写一次。`;

/** `p` 寄出的信的跳数：不空闲时是本轮的跳数加 1，空闲时是 1。库内工具只在等工具时执行；协议的 `send` 带 `from` 时，`p` 可能在等模型。 */
export function nextHops(p: Process): number {
  return (p.phase.tag === "idle" ? 0 : p.phase.turn.hops) + 1;
}

export function sender(p: Process): { kind: "process"; id: ProcessId; preset: string } {
  return { kind: "process", id: p.id, preset: p.preset.id };
}

function fail(text: string): ToolResultContent {
  return { content: textContent(text), isError: true };
}

/** `parent` 只有 post 给：停止父进程不是好建议。 */
const noProcess = (id: string, parent?: ProcessId): ToolResultContent =>
  fail(`没有进程 ${JSON.stringify(id)}。这里写进程 ID，不是预设名，也不带“进程”二字：信头“（来自进程 X，预设 Y）”和 spawn 的结果“已建进程 X”里的 X。self 只列同预设、同工作目录和你的子进程里正在运行的那些。${parent === undefined ? "" : `你的父进程是 ${parent}。`}`);

/** 给自己寄信时的下一步：有进程在等回信，直接回复就行；没有，就要写别的进程的 ID。 */
const selfPost = (p: Process): string => {
  const waiting = p.phase.tag === "idle" ? [] : p.phase.turn.replyTo;
  return waiting.length > 0 ? `等你回信的是 ${waiting.join("、")}：直接写最终回复、结束这一轮，回信会自动寄出。` : "现在没有进程在等你回信；要寄给别的进程，to 写它的进程 ID。";
};

const hopsFail = (): ToolResultContent => fail(`跳数到上限（${HOPS_MAX}）：这封信是被进程之间的信一路引出来的。结束本轮，等用户的下一封信。`);

function ok(text: string): ToolResultContent {
  return { content: textContent(text), isError: false };
}

function bad(text: string): ToolResultContent {
  return { content: textContent(`参数错误：${text}`), isError: true };
}

function show(key: string, v: Versioned): string {
  return `${key}（版本 ${v.version}，更新 ${utcDate(v.updated)}）：\n摘要：${v.brief}\n${v.value}`;
}

function overText(over: "key" | "value" | "view", bytes: number): string {
  switch (over) {
    case "key":
      return `键有 ${bytes} 字节，上限 ${MEMORY_KEY_MAX_BYTES} 字节。`;
    case "value":
      return `值有 ${bytes} 字节，上限 ${MEMORY_VALUE_MAX_BYTES} 字节。一个汉字占 3 字节。把内容拆成几个键，或者写进文件。`;
    case "view":
      return `写入后记忆视图有 ${bytes} 字节，上限 ${MEMORY_VIEW_MAX_BYTES} 字节。先删掉不需要的键，或缩短键和摘要。`;
    default:
      return unreachable(over);
  }
}

function conflict(key: string, current: Versioned | null, hint = ""): ToolResultContent {
  // 带现值时提示另起一行：值可能以任何字符结尾，接在同一行会黏在一起。
  return { content: textContent(`版本冲突，没有写入。${current ? `现在的值是 ${show(key, current)}${hint === "" ? "" : `\n${hint}`}` : `键 ${key} 现在不存在。${hint}`}`), isError: true };
}

/** 本地时间和时区在内核外格式化（见 .knowledge/kb-kernel.md）。 */
function formatSelf(v: Projection): string {
  const s = v.self;
  // 兄弟的、子进程的已经在别的段列过，这里不重复。
  const shown = new Set([...v.siblings, ...v.children].map((x) => x.id));
  const dir = (v.sameDir ?? []).filter((x) => !shown.has(x.id));
  const lines = [
    `现在：${new Date(v.now).toLocaleString("zh-CN", { hour12: false })}（${Intl.DateTimeFormat().resolvedOptions().timeZone}）`,
    `进程：${s.id}，预设 ${s.preset}${s.memory === undefined ? "" : `，记忆 ${s.memory}`}，模型 ${s.model}，已运行 ${duration(s.age)}`,
    ...(s.parent === undefined ? [] : [`父进程：${s.parent}`]),
    `阶段：${phaseText(s.phase)}`,
    `工作段：第 ${s.segment} 段${s.segmentAge === null ? "" : `，开始于 ${duration(s.segmentAge)}前`}，共 ${s.messages} 条消息`,
    `上下文：已用约 ${s.context.used} token，窗口 ${s.context.window} token`,
    `换段阈值：${s.context.threshold} token`,
    ...(s.pending === undefined ? [] : [`待换配置：${s.pending.fields.join("、")}（换段时生效）`]),
    ...(s.jobs === undefined ? [] : ["还没收到结束通知的任务：", ...s.jobs.map((j) => `- 任务 ${j.n}：${j.command.replace(/\s*\n\s*/g, " ⏎ ")}（已运行 ${duration(j.age)}${j.stopping ? "，要结束它" : ""}）`)]),
    `累计用量：输入 ${s.usage.input}，输出 ${s.usage.output}，缓存读 ${s.usage.cacheRead}，缓存写 ${s.usage.cacheWrite}（token）`,
    `${s.memory === undefined ? "同一个预设（无记忆）" : `同一个记忆库（${s.memory}）`}下${v.siblings.length === 0 ? "没有其他运行中的进程。" : "运行中的其他进程："}`,
    ...v.siblings.map((x) => `- ${x.id}：${x.preset === s.preset ? "" : `预设 ${x.preset}，`}${phaseText(x.phase)}，已运行 ${duration(x.age)}`),
    ...(dir.length === 0 ? [] : ["同一个工作目录下运行中的其他进程：", ...dir.map((x) => `- ${x.id}：预设 ${x.preset}，${phaseText(x.phase)}，已运行 ${duration(x.age)}`)]),
    ...(v.children.length === 0 ? [] : ["运行中的子进程：", ...v.children.map((x) => `- ${x.id}：预设 ${x.preset}，${phaseText(x.phase)}，已运行 ${duration(x.age)}`)]),
    ...(v.idleChildren === 0 ? [] : [`空闲的子进程：${v.idleChildren} 个`]),
    ...((v.running ?? 0) > 1 ? [`全部运行中的进程：${v.running} 个（含自己）`] : []),
  ];
  return lines.join("\n");
}

function phaseText(ph: PhaseView): string {
  switch (ph.tag) {
    case "idle":
      return ph.ended === undefined ? "空闲" : `空闲，上一轮${endedText(ph.ended)}`;
    case "awaitingModel":
      return `${ph.purpose === "handoff" ? "等模型写交接说明" : "等模型回复"}，本轮第 ${ph.steps} 步，排队消息 ${ph.queued} 条`;
    case "awaitingTool":
      return `等工具结果，本轮第 ${ph.steps} 步，排队消息 ${ph.queued} 条`;
    default:
      return unreachable(ph);
  }
}

function duration(ms: number): string {
  const s = Math.floor(ms / 1000);
  const parts: [number, string][] = [
    [Math.floor(s / 86400), "天"],
    [Math.floor(s / 3600) % 24, "小时"],
    [Math.floor(s / 60) % 60, "分"],
    [s % 60, "秒"],
  ];
  const shown = parts.filter(([n]) => n > 0).slice(0, 2);
  return shown.length === 0 ? "0 秒" : shown.map(([n, unit]) => `${n} ${unit}`).join(" ");
}
