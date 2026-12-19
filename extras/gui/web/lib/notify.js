// @ts-check
// 完成通知、标签页标题的纯逻辑。“待你看”的定义在 derive.js 的 `attention`，这里不重写。
import { goalKey, KINDS } from "./goal.js";
import { plainFirstLine } from "./plain.js";

/** 标签页标题：有待你看的进程时 “(N) tau”。 @param {number} n */
export function tabTitle(n) {
  return n > 0 ? `(${n}) tau` : "tau";
}

/**
 * 谁刚进入“待你看”。
 * `prev` 是上一次看到的那批进程 ID，null 表示还没看过；`ready` 为假（数据没读全）时不动。
 * 第一次看到（页面刚打开）只记下，不算进入。离开再进入算新的一轮。
 * @param {ReadonlySet<string> | null} prev @param {readonly string[]} ids @param {boolean} ready
 * @returns {{ next: ReadonlySet<string> | null, entered: string[] }}
 */
export function watchAttention(prev, ids, ready) {
  if (!ready) return { next: prev, entered: [] };
  const next = new Set(ids);
  if (prev === null) return { next, entered: [] };
  return { next, entered: ids.filter((id) => !prev.has(id)) };
}

/**
 * 该不该弹通知：开关开着、浏览器许可了、页面不在前台。
 * @param {{ enabled: boolean, permission: string, away: boolean }} o
 */
export function shouldNotify(o) {
  return o.enabled && o.permission === "granted" && o.away;
}

/** 第一个非空行，超过 `max` 个字就截短。 @param {string} text @param {number} [max] */
export function firstLine(text, max = 80) {
  const line = plainFirstLine(text);
  const chars = Array.from(line);
  return chars.length > max ? chars.slice(0, max).join("") + "…" : line;
}

/**
 * 当前段里最后一条助手消息的文字。没有文字（只调了工具）时是空串。
 * @param {readonly { role: string, content?: unknown }[]} messages
 */
export function lastReply(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== "assistant" || !Array.isArray(m.content)) continue;
    return m.content.filter((b) => b && b.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
  }
  return "";
}

/**
 * 通知的标题和正文：标题是进程的显示名，正文是结束原因加最终回复的第一行。
 * 目标结束的（`goal` 有值）：标题加“目标结束 · 种类”，正文是理由的前三行。
 * @param {string} name @param {string} ended @param {string} reply
 * @param {{ kind: import("./goal.js").EndKind, reason: string }} [goal]
 */
export function notifyText(name, ended, reply, goal) {
  if (goal) {
    const lines = goal.reason.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
    return { title: `${name} · 目标结束 · ${KINDS[goal.kind].word}`, body: lines.slice(0, 3).join("\n") };
  }
  const line = firstLine(reply);
  return { title: name, body: line === "" ? ended : `${ended}：${line}` };
}

/** 一轮结束时摘要可能还没重读：最多等这么久（毫秒），到了就按手上的摘要判。 */
export const GOAL_WAIT_MS = 5000;

/**
 * “新结果”：根进程（人建的，没有父进程）一轮结束，不管什么原因。出错的子进程走 `attention`，这里不管。
 * 有目标在进行的进程，一轮结束不算（桥马上续跑它）；目标结束才算，根进程的目标和用户设的目标都算（gui.md 5.5、第 9 节）。
 *
 * 时序（不误报、不漏报）：
 * - 目标结束是一个事件：这一次摘要里是 `ended:<时刻>`，上一次是 `run`（或别的时刻的 `ended`）。页面刚打开时已经结束的、从没见过 `run` 的，都不触发。
 * - 一轮结束（busy 变空闲）时，摘要可能比这条 `update` 旧：旧摘要说“没有目标”会误报，说“进行中”会漏报模型刚用 `goal_end` 结束的那一次。
 *   所以不当场判，记进 `pending`（带时刻），等 `o.settled`（不给就当已经读过；摘要已经读过这条 `update` 之后的目标文件）再判：目标进行中就丢掉；
 *   其余（没有目标、旧的已结束）是平常的一轮结束，算新结果。`o.settled` 一直不来（读失败），`GOAL_WAIT_MS` 以后按手上的判。
 * - 模型在一轮中间用 `goal_end` 结束：事件在这一轮还在跑时到，记进 `covered`，这一轮结束时不再算一次。事件和这一轮结束在同一次里到，也只算一次；
 *   事件在这一轮结束以后才到（摘要旧，或桥结束的卡住、出错、被停止），pending 被事件顶掉。
 * `prev` 是上一次的结果，null 表示还没看过：第一次只记下谁在跑、目标什么样，已经结束的轮不算。`ready` 为假（包括摘要还没读到）时不动。
 * 用户在页面前台、聚焦到某个进程，它的新结果就清掉；页面不在前台时不清（人不在看）。没了的进程也清掉。
 * `ended` 是这一次要通知的进程（一轮结束和目标结束合起来），`goalEnded` 是其中目标结束的那些，带种类和理由。
 * @typedef {{ busy: Readonly<Record<string, boolean>>, keys: Readonly<Record<string, string>>, pending: Readonly<Record<string, number>>, covered: ReadonlySet<string>, results: ReadonlySet<string> }} Results
 * @typedef {{ status?: "run" | "ended", text?: string, by?: "user" | "model", end?: { kind: import("./goal.js").EndKind, reason: string, at: number } }} GoalBrief
 * @param {Results | null} prev
 * @param {readonly { id: string, root: boolean, busy: boolean, goal?: GoalBrief | null }[]} procs
 * @param {{ focusedId: string | null, away: boolean, ready: boolean, settled?: boolean, now?: number }} o
 * @returns {{ next: Results | null, ended: string[], goalEnded: { id: string, kind: import("./goal.js").EndKind, reason: string }[] }}
 */
export function trackResults(prev, procs, o) {
  if (!o.ready) return { next: prev, ended: [], goalEnded: [] };
  const settled = o.settled ?? true;
  const now = o.now ?? 0;
  const busy = Object.fromEntries(procs.map((p) => [p.id, p.busy]));
  const keys = Object.fromEntries(procs.map((p) => [p.id, goalKey(p.goal)]));
  if (prev === null) return { next: { busy, keys, pending: {}, covered: new Set(), results: new Set() }, ended: [], goalEnded: [] };
  const fire = new Set();
  /** @type {{ id: string, kind: import("./goal.js").EndKind, reason: string }[]} */
  const goalEnded = [];
  const pending = { ...prev.pending };
  const covered = new Set(prev.covered);
  for (const p of procs) {
    const was = prev.busy[p.id] === true;
    const before = prev.keys[p.id] ?? "none";
    const key = keys[p.id] ?? "none";
    const turnEnd = p.root && was && !p.busy;
    if (key.startsWith("ended:") && key !== before && (before === "run" || before.startsWith("ended:")) && (p.root || p.goal?.by === "user") && p.goal?.end) {
      fire.add(p.id);
      goalEnded.push({ id: p.id, kind: p.goal.end.kind, reason: p.goal.end.reason });
      delete pending[p.id];
      if (p.busy) covered.add(p.id);
      else if (turnEnd) continue;
    }
    if (turnEnd) {
      if (covered.delete(p.id)) continue;
      pending[p.id] = now;
    }
  }
  const byId = new Map(procs.map((p) => [p.id, p]));
  for (const [id, at] of Object.entries(pending)) {
    const p = byId.get(id);
    if (!p) {
      delete pending[id];
      continue;
    }
    if (!settled && now - at < GOAL_WAIT_MS) continue;
    delete pending[id];
    if (keys[id] !== "run") fire.add(id);
  }
  for (const id of [...covered]) if (!byId.has(id)) covered.delete(id);
  const alive = new Set(procs.map((p) => p.id));
  const results = new Set([...prev.results, ...fire].filter((id) => alive.has(id) && (o.away || id !== o.focusedId)));
  return { next: { busy, keys, pending, covered, results }, ended: [...fire], goalEnded };
}

/** 标题和图标算的数：待你看和新结果去重后的进程数。 @param {readonly string[]} attentionIds @param {ReadonlySet<string>} results */
export function unseenCount(attentionIds, results) {
  return new Set([...attentionIds, ...results]).size;
}
