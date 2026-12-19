// @ts-check
// 把一段的 pi-ai 消息变成界面要显示的条目。信的来历读消息的 `tau`（内核写的结构），不解析文字。
// 任务（D117）的结束通知是内核写的用户消息，靠 `tau.jobs` 认；库里旧段的完成通知是带前缀的用户的信，靠 `bgName` 认那一个前缀（kb-gui 的“信的来历”）。
/** @typedef {import("./types.js").Message} Message */
/** @typedef {import("./types.js").Ended} Ended */
/** @typedef {import("./types.js").PhaseView} PhaseView */
import { noticeJobs, resultJob } from "./jobs.js";
import { plainFirstLine } from "./plain.js";
import { goalCallView, goalLetterText, parseResume, progressOf } from "./goal.js";

/** 新段第一条消息的开头和带过来的用户消息前的一行（`src/kernel/context.ts`）：只用来切出交接说明和带过来的消息。 */
export const HANDOFF_HEADER = "（这是你在上一个工作段结束时写的交接说明。）\n\n";
const NOTE_HEADER = "【接着做】这是你换段前写给自己的交接说明。\n\n";
export const CARRY_HEADER = "（下面是写交接说明时还没处理的用户消息。）";

/**
 * 一封信，来自消息的 `tau.letters`。`user`：用户的信；`bg`：旧段里带前缀的完成通知（`name` 是任务名；D117 的通知不是信，见 `Notice`）；
 * `process`：别的进程的信，`waiting` 是写信时它在等回信（有 `replyTo`）；
 * `reply`：回信，`ended` 是那一轮的结束原因。`hops` 是跳数；没有 `tau` 的旧消息没有它。
 * @typedef {{ from: "user", text: string, hops?: number }
 *   | { from: "bg", name: string, text: string, hops?: number }
 *   | { from: "process", id: string, preset: string, waiting: boolean, text: string, hops?: number }
 *   | { from: "reply", id: string, endedText: string, ended: Ended, text: string, hops?: number }} Letter
 */
/** 任务结束的通知（D117）：内核写的用户消息，不是信。`jobs` 是 `tau.jobs`（一项一个任务），`text` 是通知原文，原样显示，不解析。 @typedef {{ jobs: NoticeJob[], text: string }} Notice */
/** @typedef {{ n: number, command: string, outcome: string, code?: number, ms?: number }} NoticeJob */
/** @typedef {{ hash: string, mimeType: string }} ImageRef */
/** `filled`：内核补的结果，`interrupted` 被中断，`skipped` 未执行；真实的工具结果是 null。`job`：这个结果和任务有关（D117，`running` 是放了手，`ended` 是结束了它），没有关系就没有这个键。 @typedef {{ seq: number, ts: number, text: string, summary: string, images: ImageRef[], isError: boolean, filled: "interrupted" | "skipped" | null, job?: { n: number, state: "running" | "ended", own?: true } }} CallResult */
/** `status`：`pending` 还没有结果，`ok`，`error`（工具报错），`interrupted`（被中断，结果未知），`skipped`（未执行）。`goal`：`todo`、`goal_set`、`goal_end` 三个调用的工具条视图（`lib/goal.js` 的 `goalCallView`），别的调用没有这个键。 @typedef {{ id: string, name: string, args: Record<string, unknown>, summary: string, status: "pending" | "ok" | "error" | "interrupted" | "skipped", result: CallResult | null, goal?: import("./goal.js").CallGoal }} Call */
/**
 * @typedef {{ kind: "user", seq: number, ts: number, note: string | null, nearText: string | null, notice: Notice | null, letters: Letter[], images: ImageRef[] }
 *   | { kind: "handoff", seq: number, ts: number, note: string, carried: string | null, originals: string | null, brief: string | null, images: ImageRef[] }
 *   | { kind: "assistant", seq: number, ts: number, text: string, thinking: string, calls: Call[], stopReason: string | null, errorMessage: string | null }
 *   | { kind: "orphanResult", seq: number, ts: number, name: string, result: CallResult }
 *   | { kind: "fold", count: number, from: number, to: number }
 *   | { kind: "goalSet", seq: number, ts: number, text: string }
 *   | { kind: "resume", seq: number, ts: number, n: number, left: number | null, next: string | null, from: { k: number, n: number } | null, idle: boolean, idleRun: number, raw: string }
 *   | { kind: "halt", seq: number, ts: number, k: number | null, n: number | null, left: number | null }
 *   | import("./goal.js").GoalEndItem} Item
 * 目标的四种条目（D123，gui.md 5.5）：`goalSet` 设目标的信（`text` 是目标原文，前缀和末尾固定的话已去掉）；`resume` 续跑信（一行；`from` 是上一轮停在 k/n，`idle` 上一轮没有动作、`idleRun` 是连续第几次）；
 * `halt` 是“这一轮停在半路”那一行，排在续跑前面；`goalEnd` 不由 `itemsOf` 产生，由 `withGoalEnd` 按目标文件插入。k、n 读本段里 `todo` 调用留下的清单，没有就是 null。
 */

/**
 * @param {string} s
 * @param {number} max 按字符数
 */
export function clipText(s, max) {
  if (s.length <= max) return s;
  const chars = Array.from(s);
  return chars.length <= max ? s : chars.slice(0, max).join("") + "…";
}

/** 第一个去掉首尾空白后非空的行。导出名不叫 firstLine，免得和 notify.js 的同名。 @param {string} s */
export function firstTextLine(s) {
  const t = s.trimStart();
  const j = t.indexOf("\n");
  return (j < 0 ? t : t.slice(0, j)).trimEnd();
}

/**
 * 内容块里的文字。
 * @param {string | ({ type: string, text?: string })[]} content
 */
export function textOf(content) {
  if (typeof content === "string") return content;
  return content.flatMap((c) => (c.type === "text" && typeof c.text === "string" ? [c.text] : [])).join("\n");
}

/**
 * 内容块里的图片。`data` 是 `blob:<hash>`；不是这个形式的（例如还没入库的 base64）不算。
 * @param {string | ({ type: string, data?: string, mimeType?: string })[]} content
 * @returns {ImageRef[]}
 */
export function imagesOf(content) {
  if (typeof content === "string") return [];
  return content.flatMap((c) => (c.type === "image" && typeof c.data === "string" && c.data.startsWith("blob:") ? [{ hash: c.data.slice(5), mimeType: c.mimeType ?? "image/png" }] : []));
}

/**
 * 结束原因的界面文字。出错带原因（回信里的出错原因内核已经截短）。
 * @param {Ended} ended
 */
export function endedLabel(ended) {
  if (ended === "done") return "正常结束";
  if (ended === "stepLimit") return "步数用完";
  if (ended === "stopped") return "被停止";
  return `出错：${ended.error}`;
}

/**
 * 一条用户消息的文本：`content` 是字符串就是它，是数组就是第一个文本块（`tau.letters[].at` 指的就是它）。
 * @param {import("./types.js").UserMessage} m
 */
function tauText(m) {
  if (typeof m.content === "string") return m.content;
  const first = m.content.find((c) => c.type === "text");
  return first && first.type === "text" ? first.text : "";
}

/**
 * 旧段里后台任务的完成通知的名字；不是这种信返回 null。只为库里的旧段：它不是进程寄的信，是带前缀的用户的信（老的 bash 通知脚本、老的 bg_run 写的）。新的通知靠 `tau.jobs`。
 * @param {string} text
 */
export function bgName(text) {
  return /^\[后台任务 ([A-Za-z0-9_-]{1,40})\] /.exec(text)?.[1] ?? null;
}

/** 程序提醒的界面标签。 */
export const NEAR_NOTE = "上下文快满，已提醒模型先存状态";

/**
 * 一封信的视图。
 * @param {import("./types.js").LetterMeta} meta
 * @param {string} text
 * @returns {Letter}
 */
function letterOf(meta, text) {
  const f = meta.from;
  if (f.kind === "user") {
    const name = bgName(text);
    return name === null ? { from: "user", text, hops: meta.hops } : { from: "bg", name, text, hops: meta.hops };
  }
  if (f.reply) return { from: "reply", id: f.id, endedText: endedLabel(f.reply.ended), ended: f.reply.ended, text, hops: meta.hops };
  return { from: "process", id: f.id, preset: f.preset, waiting: meta.replyTo !== undefined, text, hops: meta.hops };
}

/**
 * 一条用户消息：上一轮的说明、交接说明、信。全部读 `tau`，不解析文字。没有 `tau` 的旧消息是普通用户消息：整段文字一封用户的信。
 * 文字被截过的消息，`tau.letters` 没有 `at`：整段文字当成一封信，发送者取第一封。
 * @param {import("./types.js").UserMessage} m
 * `nearText` 不是 null：快到换段阈值的程序提醒（`tau.near`），`note` 是 null（那是“自动加在信前”的上一轮说明），界面标签用 `NEAR_NOTE`，`nearText` 是全文，没有信。
 * `notice` 不是 null：任务结束的通知（`tau.jobs`），没有信。
 * @returns {{ note: string | null, nearText: string | null, notice: Notice | null, handoff: { note: string, carried: string | null, originals: string | null, brief: string | null } | null, letters: Letter[], images: ImageRef[] }}
 */
export function parseUser(m) {
  const text = tauText(m);
  const images = imagesOf(m.content);
  const tau = m.tau;
  if (!tau) return { note: null, nearText: null, notice: null, handoff: null, letters: [{ from: "user", text }], images };
  // 内核在快到换段阈值时写进段的提醒：不是信，只认 `tau.near`，不看文字。
  if (tau.near === true) return { note: null, nearText: text, notice: null, handoff: null, letters: [], images };
  // 任务的结束通知（D117）：内核写的用户消息，不是信（`letters` 是空的），只认 `tau.jobs`。
  const jobs = noticeJobs(m);
  if (jobs !== null) return { note: null, nearText: null, notice: { jobs, text }, handoff: null, letters: [], images };
  const note = tau.after === undefined ? null : `上一轮${endedLabel(tau.after)}`;
  const ats = tau.letters.flatMap((l) => (l.at ? [l.at] : []));
  // 没有文字的信（只有图片）没有 `at`；有文字却一封都没有 `at`，是文字被截过。
  const clipped = ats.length === 0 && text !== "";
  /** @type {Letter[]} */
  const letters = clipped ? (tau.letters[0] ? [letterOf(tau.letters[0], text)] : []) : tau.letters.map((l) => letterOf(l, l.at ? text.slice(l.at[0], l.at[1]) : ""));
  if (tau.handoff !== true) return { note, nearText: null, notice: null, handoff: null, letters, images };
  // 换段后的第一条：说明在前，带过来的消息（有正文的信）在后。D116 起的第一条按 `tau.note` 取说明（它前面还有用户原话块和简略视图）；旧的第一条按旧开头切。
  const nt = tau.note && tau.note[0] <= tau.note[1] && tau.note[1] <= text.length ? tau.note : null;
  const from = nt ? nt[0] : text.startsWith(HANDOFF_HEADER) ? HANDOFF_HEADER.length : 0;
  // 简略视图：只用 `tau.brief` 找到这一块，原样取出，不解析里面的行。说明到它前面的空行为止。
  const b = tau.brief && tau.brief[0] >= (nt ? 0 : from) && tau.brief[0] <= tau.brief[1] && tau.brief[1] <= text.length ? tau.brief : null;
  const brief = b ? text.slice(b[0], b[1]) : null;
  // 只看实际写进消息的原话。tau.users 还存着没展示的条目。没有简略视图时，按说明位置退回固定标题。
  const end = nt ? b?.[0] ?? (text.endsWith(NOTE_HEADER, nt[0]) ? nt[0] - NOTE_HEADER.length : 0) : 0;
  const originals = end > 2 && text.endsWith("\n\n", end) ? text.slice(0, end - 2) : null;
  const noteEnd = nt ? nt[1] : b ? (b[0] - 2 >= from && text.slice(b[0] - 2, b[0]) === "\n\n" ? b[0] - 2 : b[0]) : -1;
  if (ats.length === 0) {
    const at = nt || b ? noteEnd : text.indexOf("\n\n" + CARRY_HEADER, from);
    return { note: null, nearText: null, notice: null, handoff: { note: text.slice(from, at < 0 ? text.length : at), carried: null, originals, brief }, letters: [], images };
  }
  const first = Math.min(...ats.map((a) => a[0]));
  const last = Math.max(...ats.map((a) => a[1]));
  const at = nt || b ? noteEnd : text.lastIndexOf("\n\n" + CARRY_HEADER, first);
  return { note: null, nearText: null, notice: null, handoff: { note: text.slice(from, at < 0 ? first : at), carried: text.slice(first, last), originals, brief }, letters: [], images };
}

/**
 * 这一轮是谁开的：看开头那封信的发送者。
 * @param {import("./types.js").UserMessage} m
 */
export function describeStart(m) {
  const p = parseUser(m);
  if (p.notice !== null) return "由后台任务的完成通知开始";
  const l = p.letters[0];
  if (l?.from === "process") return `由 ${l.preset} 的来信开始`;
  if (l?.from === "bg") return "由后台任务的完成通知开始";
  return l?.from === "reply" ? "开始" : "由你的来信开始";
}

/**
 * 工具调用的一行摘要：参数里有字符串 command 就取它（bash 和手写的工具定义都一样），
 * 读写改取路径，其它取第一个字符串参数。
 * @param {string} name
 * @param {Record<string, unknown>} args
 */
export function summarizeCall(name, args) {
  /** @type {unknown} */
  let v;
  if (typeof args["command"] === "string") v = args["command"];
  else if (name === "read" || name === "write" || name === "edit") v = args["path"] ?? args["file_path"] ?? args["filePath"];
  if (typeof v !== "string") v = Object.values(args).find((x) => typeof x === "string");
  if (typeof v !== "string") return Object.keys(args).length === 0 ? "" : clipText(JSON.stringify(args), 80);
  return clipText(firstTextLine(v), 80);
}

/** @param {import("./types.js").ToolResultMessage} m @param {number} seq @returns {CallResult} */
function resultOf(m, seq) {
  const text = textOf(m.content);
  const job = resultJob(m);
  return { seq, ts: m.timestamp, text, summary: clipText(firstTextLine(text), 100), images: imagesOf(m.content), isError: m.isError, filled: m.tau?.filled ?? null, ...(job === null ? {} : { job }) };
}

/** @param {CallResult | null} r @returns {Call["status"]} */
function statusOf(r) {
  if (r === null) return "pending";
  if (r.filled) return r.filled;
  return r.isError ? "error" : "ok";
}

/**
 * 一段的消息变成条目。助手消息里的工具调用按位置配上它后面连着的工具结果（同内核：ID 来自模型，可能为空或重复）；多出来的结果单列。
 * 条目的 `seq` 是消息在段里的序号。`messages` 是从第 `base` 条起的一截时，传 `base`：所有输出里的 seq 都加上它。
 * @param {readonly Message[]} messages
 * @param {number} [base]
 * @returns {Item[]}
 */
export function toItems(messages, base = 0) {
  const claimed = new Set();
  /** 助手消息的序号 → 它后面连着的结果（按顺序）。 @type {Map<number, { seq: number, m: import("./types.js").ToolResultMessage }[]>} */
  const following = new Map();
  /** @type {{ seq: number, m: import("./types.js").ToolResultMessage }[] | null} */
  let run = null;
  messages.forEach((m, seq) => {
    if (m.role === "assistant") {
      run = [];
      following.set(seq, run);
    } else if (m.role === "user") run = null;
    else if (m.role === "toolResult" && run) run.push({ seq, m });
  });
  /** @type {Item[]} */
  const items = [];
  /** 上一次成功的 `todo` 清单（本段里）；是否开了一轮、这一轮有没有动作、连续没有动作的轮数（认续跑信的“上一轮没有动作”）。 @type {{ text: string, status: "todo" | "now" | "done" }[] | null} */
  let lastTodo = null;
  let haveTurn = false;
  let acted = false;
  let idleChain = 0;
  messages.forEach((m, seq) => {
    if (m.role === "user") {
      const p = parseUser(m);
      if (p.handoff) {
        items.push({ kind: "handoff", seq: seq + base, ts: m.timestamp, ...p.handoff, images: p.images });
        haveTurn = true;
        acted = false;
        idleChain = 0;
        return;
      }
      // 目标的信：设目标、续跑。它们是用户的信，认前缀；一条消息合并了几封信，`parseUser` 已按 `tau.letters` 的 `at` 切开，逐封认。
      /** @type {Item[]} */
      const extra = [];
      /** @type {Letter[]} */
      const rest = [];
      const opener = opensGoalTurn(messages, seq);
      let prevIdle = false;
      if (opener) {
        prevIdle = haveTurn && !acted;
        idleChain = prevIdle ? idleChain + 1 : 0;
        haveTurn = true;
        acted = false;
      }
      for (const l of p.letters) {
        const g = l.from === "user" ? goalLetterText(l.text) : null;
        const r = l.from === "user" && g === null ? parseResume(l.text) : null;
        if (g !== null) extra.push({ kind: "goalSet", seq: seq + base, ts: m.timestamp, text: g });
        else if (r !== null) extra.push({ kind: "resume", seq: seq + base, ts: m.timestamp, n: r.n, left: r.left, next: r.next, from: progressOf(lastTodo), idle: prevIdle, idleRun: prevIdle ? idleChain : 0, raw: l.text });
        else rest.push(l);
      }
      const bare = extra.length > 0 && rest.length === 0 && p.note === null && p.nearText === null && p.notice === null && p.images.length === 0;
      if (!bare) items.push({ kind: "user", seq: seq + base, ts: m.timestamp, note: p.note, nearText: p.nearText, notice: p.notice, letters: rest, images: p.images });
      // 上一条是正常结束的助手消息（没有工具调用）、紧接着是续跑：目标停在半路。
      const resume = extra.find((x) => x.kind === "resume");
      if (resume && resume.kind === "resume") {
        let q = seq - 1;
        while (q >= 0 && isNear(messages[q])) q--;
        const prev = messages[q];
        if (prev?.role === "assistant" && prev.stopReason !== "error" && prev.stopReason !== "aborted" && !prev.content.some((b) => b.type === "toolCall")) {
          const pr = progressOf(lastTodo);
          items.push({ kind: "halt", seq: seq + base, ts: m.timestamp, k: pr?.k ?? null, n: pr?.n ?? null, left: resume.left });
        }
      }
      items.push(...extra);
    } else if (m.role === "assistant") {
      /** @type {Call[]} */
      const calls = [];
      const mine = following.get(seq) ?? [];
      let k = 0;
      for (const b of m.content) {
        if (b.type !== "toolCall") continue;
        const r = mine[k++];
        if (r) claimed.add(r.seq);
        const result = r ? resultOf(r.m, r.seq + base) : null;
        const status = statusOf(result);
        const gv = goalCallView(b.name, b.arguments, status, lastTodo);
        lastTodo = gv.last;
        calls.push({ id: b.id, name: b.name, args: b.arguments, summary: summarizeCall(b.name, b.arguments), status, result, ...(gv.view === null ? {} : { goal: gv.view }) });
      }
      if (calls.length > 0) acted = true;
      items.push({
        kind: "assistant",
        seq: seq + base,
        ts: m.timestamp,
        text: m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(""),
        thinking: m.content.flatMap((b) => (b.type === "thinking" ? [b.thinking] : [])).join("\n"),
        calls,
        stopReason: m.stopReason ?? null,
        errorMessage: m.errorMessage ?? null,
      });
    }
  });
  messages.forEach((m, seq) => {
    if (m.role === "toolResult" && !claimed.has(seq)) items.push({ kind: "orphanResult", seq: seq + base, ts: m.timestamp, name: m.toolName, result: resultOf(m, seq + base) });
  });
  return items.sort((a, b) => seqOf(a) - seqOf(b));
}

/** 第 `i` 条用户消息是不是一轮的开头（给目标的“上一轮有没有动作”用）：前面（跳过程序提醒）不是工具结果，或带 `tau.after`；任务通知不算。 @param {readonly Message[]} messages @param {number} i */
function opensGoalTurn(messages, i) {
  const m = messages[i];
  if (m?.role !== "user" || m.tau?.near === true || noticeJobs(m) !== null) return false;
  let p = i - 1;
  while (p >= 0 && isNear(messages[p])) p--;
  return messages[p]?.role !== "toolResult" || m.tau?.after !== undefined;
}

/** @type {WeakMap<readonly Message[], { base: number, items: Item[] }>} */
const itemsCache = new WeakMap();

/**
 * `toItems` 按消息数组缓存：同一个数组回同一个结果对象。
 * 前提：缓存里的消息数组从不原地改（新消息进来总是生成新数组），返回的条目只读。
 * 同一个数组 `base` 不同就重算。
 * @param {readonly Message[]} messages
 * @param {number} [base]
 * @returns {Item[]}
 */
export function itemsOf(messages, base = 0) {
  const hit = itemsCache.get(messages);
  if (hit && hit.base === base) return hit.items;
  const items = toItems(messages, base);
  itemsCache.set(messages, { base, items });
  return items;
}

/** @param {Item} x */
function seqOf(x) {
  return x.kind === "fold" ? x.from : x.seq;
}

/**
 * 中间的条目太多时折成一条：留开头 `head` 条、结尾 `tail` 条。
 * @param {Item[]} items
 * @param {number} head
 * @param {number} tail
 * @returns {Item[]}
 */
export function foldMiddle(items, head, tail) {
  if (items.length <= head + tail + 1) return items;
  const hidden = items.slice(head, items.length - tail);
  const first = hidden[0];
  const last = hidden[hidden.length - 1];
  if (!first || !last || first.kind === "fold" || last.kind === "fold") return items;
  return [...items.slice(0, head), { kind: "fold", count: hidden.length, from: first.seq, to: last.seq }, ...items.slice(items.length - tail)];
}

/**
 * “在做什么”：最后一条助手消息里最后一个工具调用（名字加参数摘要），没有就取它的文字的第一行。
 * @param {readonly Message[]} messages
 */
export function describeNow(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "assistant") continue;
    const calls = m.content.flatMap((b) => (b.type === "toolCall" ? [b] : []));
    const call = calls[calls.length - 1];
    if (call) {
      const s = summarizeCall(call.name, call.arguments);
      return s === "" ? call.name : `${call.name} ${s}`;
    }
    return clipText(plainFirstLine(m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("")), 80);
  }
  return "";
}

/**
 * 进程在当前阶段是从什么时刻开始待的：等模型和空闲时是最后一条消息的时间戳，等工具时是带调用的那条助手消息的时间戳。没有消息是 null。
 * @param {readonly Message[]} messages
 * @param {PhaseView["tag"]} tag
 * @returns {number | null}
 */
export function phaseStartedAt(messages, tag) {
  if (tag === "awaitingTool") {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m?.role === "assistant") return m.timestamp;
    }
  }
  return messages[messages.length - 1]?.timestamp ?? null;
}

/**
 * 一段里最后一条消息的时间戳。
 * @param {readonly Message[]} messages
 * @returns {number | null}
 */
export function lastMessageAt(messages) {
  return messages[messages.length - 1]?.timestamp ?? null;
}

/**
 * 当前段里能从它前面分叉的位置：用户消息的段内序号，新的在后。
 * @param {readonly Message[]} messages
 * @returns {number[]}
 */
export function forkPoints(messages) {
  return messages.flatMap((m, i) => (m.role === "user" && m.tau?.near !== true ? [i] : []));
}

/** 是不是内核加的“快到换段阈值”提醒（只认 `tau.near`）。 @param {Message | undefined} m */
function isNear(m) {
  return m?.role === "user" && m.tau?.near === true;
}

/**
 * 第 `i` 条是不是一轮的开头：用户消息，前面不是工具结果；或者前面是工具结果但带 `tau.after`
 * （上一轮没正常结束，停在工具结果上，下一封信带说明开新的一轮）。
 * 任务结束的通知（`noticeJobs` 认得的用户消息）不一定开一轮（D117 规则 5）：
 * - 运行中到的通知在安全点并进段，前面是工具结果，和运行中到的信一样不开一轮。
 * - 上一轮被停止、步数用完或出错的空闲进程，内核只把通知写进段，不叫醒它。
 * 所以通知前面不是工具结果、后面紧跟着助手消息，才算开了一轮；它是最后一条时，看进程是不是在跑。
 * 认不出的一种：通知叫醒了进程，第一次请求就失败（失败的回复不入段）。这时按没开算，这一轮从更早的信算起，只会多显示，不会少。
 * @param {readonly Message[]} messages
 * @param {number} i
 * @param {boolean} running 进程在跑（只在通知是最后一条时用）
 */
function opensTurn(messages, i, running) {
  const m = messages[i];
  if (m?.role !== "user" || m.tau?.near === true) return false;
  let p = i - 1;
  while (p >= 0 && isNear(messages[p])) p--; // 程序提醒不算信，跳过它看前一条
  const afterResult = messages[p]?.role === "toolResult";
  if (noticeJobs(m) !== null) {
    if (afterResult) return false;
    const next = messages[i + 1];
    return next === undefined ? running : next.role === "assistant";
  }
  return !afterResult || m.tau?.after !== undefined;
}

/**
 * 这一轮开头那封信的序号：最后一封开新一轮的用户消息（见 `opensTurn`），连着的用户消息取第一条。
 * （运行中到的信在安全点并进段，前面是工具结果。）段里没有时是 null：这一轮中途换过段，开头在上一段。
 * @param {readonly Message[]} messages
 * @param {boolean} [running] 进程在跑；拿不到进程状态的调用点不传，按“没在跑”算
 * @returns {number | null}
 */
export function turnStart(messages, running = false) {
  let i = messages.length - 1;
  while (i >= 0 && !opensTurn(messages, i, running)) i--;
  if (i < 0) return null;
  // 往前连着的用户消息取第一条；提醒不是信，跳过它继续往前（它本身不会成为返回值）。
  for (let p = i - 1; p >= 0; p--) {
    if (isNear(messages[p])) continue;
    if (messages[p]?.role !== "user" || noticeJobs(messages[p]) !== null) break; // 通知后面跟的是用户消息，它没开这一轮
    i = p;
  }
  const first = messages[i];
  if (i === 0 && first?.role === "user" && first.tau?.handoff === true) return null;
  return i;
}

/**
 * 换段信（`send` 带 `handoff`）要生效，段里得已有助手消息：新进程的第一封信、刚换段的新段开头，标记都作废
 * （[kb-kernel 的换段信](../../../../.knowledge/kb-kernel.md#换段信)）。界面在这两种情形下禁用“换段”。
 * @param {readonly Message[]} messages 当前段
 */
export function canHandoff(messages) {
  return messages.some((m) => m.role === "assistant");
}

/**
 * “换段”按钮寄的信的正文。换段信原样带进新段，模型在新段里接着处理它，所以写明不用做别的事。
 * 它和写信框寄的信一样写进段，消息流里看得见（在交接说明下面“带过来的用户消息”里）。
 */
export const HANDOFF_LETTER = "这封信是界面为了换段寄的，换段已经完成。没有别的事要做，回一句“已换段”就结束。";
