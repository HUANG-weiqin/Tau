// @ts-check
// 目标（D123）的纯逻辑：种类、消息认法、清单的差异、摘要、结束卡。不碰 DOM，不发请求。
// 名字和前缀照 `extras/tools/goal_store.ts`（KIND_ZH、GOAL_PREFIX、RESUME_PREFIX、GOAL_LETTER_TAIL）；
// 界面不 import 它（extras/gui/web 是浏览器代码），所以抄一份，`test/extras/gui/goal-lib.test.ts` 对着它查。
import { plainFirstLine } from "./plain.js";

/** @typedef {"done" | "blocked" | "stuck" | "error" | "stopped" | "user"} EndKind */
/** @typedef {{ text: string, status: "todo" | "now" | "done", at?: number }} Step */
/** `/api/goal/list` 的一项。 @typedef {{ process: string, text?: string, by?: "user" | "model", at?: number, status?: "run" | "ended", end?: { kind: EndKind, reason: string, at: number }, cleared: boolean, stepsDone: number, stepsTotal: number, step: string | null, stepN?: number | null, resumes: number, idleRuns: number }} GoalSummary */
/** `/api/goal/get` 的整份目标。 @typedef {{ text?: string, by?: "user" | "model", at?: number, status?: "run" | "ended", end?: { kind: EndKind, reason: string, at: number, reported?: true }, cleared?: true, steps: Step[], resumes: { at: number, idle: number }[], idleRuns: number, handled?: number }} GoalFile */

/** 连续没有动作的续跑到这个数，桥就以“卡住”结束目标（kb-extras）。 */
export const IDLE_LIMIT = 3;

export const GOAL_PREFIX = "【目标】";
export const RESUME_PREFIX = "【目标续跑";
export const GOAL_LETTER_TAIL = "我不在电脑前。做完了，或有只能由我定的事，用 goal_end 写理由结束。";

/**
 * 每种结束：中文词、谁结束的（`model` 它、`ui` 界面按规则、`user` 你）、目标条的样子。
 * @type {Record<EndKind, { word: string, by: "model" | "ui" | "user", tone: "quiet" | "acc" | "hatch" | "warn" | "hollow" }>}
 */
export const KINDS = {
  done: { word: "完成", by: "model", tone: "quiet" },
  blocked: { word: "需要你", by: "model", tone: "acc" },
  stuck: { word: "卡住", by: "ui", tone: "hatch" },
  error: { word: "出错", by: "ui", tone: "warn" },
  stopped: { word: "被停止", by: "user", tone: "hollow" },
  user: { word: "你结束的", by: "user", tone: "hollow" },
};

/** 结束卡右上角写谁结束的。 */
export const BY_ZH = { model: "它结束的", ui: "界面按规则结束的", user: "你结束的" };

/** 进行中的目标条上的键。 */
export const RUN_KEYS = [
  { act: "edit", label: "改" },
  { act: "end", label: "结束" },
];

/**
 * 结束以后目标条、结束卡、目标页上的键（gui.md 5.5 的表）。`act`：`resume` 接着跑（完成的写“没做完”），`reply` 去回话（聚焦写信框），`edit` 改目标，`collapse` 收起（`/api/goal/clear`）。
 * @param {EndKind} kind
 * @returns {{ act: "resume" | "reply" | "edit" | "collapse", label: string }[]}
 */
export function endKeys(kind) {
  switch (kind) {
    case "done":
      return [{ act: "resume", label: "没做完" }, { act: "collapse", label: "收起" }];
    case "blocked":
      return [{ act: "reply", label: "去回话" }, { act: "collapse", label: "收起" }];
    case "stuck":
      return [{ act: "resume", label: "接着跑" }, { act: "edit", label: "改目标" }, { act: "collapse", label: "收起" }];
    case "error":
    case "stopped":
    case "user":
      return [{ act: "resume", label: "接着跑" }, { act: "collapse", label: "收起" }];
  }
}

/** @param {number} n */
export const pad2 = (n) => String(n).padStart(2, "0");

/** @param {string} s @param {number} max 按字符数 */
function clip(s, max) {
  const a = Array.from(s);
  return a.length <= max ? s : a.slice(0, max).join("") + "…";
}

// ---------- 消息认法 ----------

/**
 * 设目标的信：用户的信，正文以 `【目标】` 开头。返回目标原文（去掉前缀和末尾固定的一行）；不是返回 null。
 * @param {string} text
 * @returns {string | null}
 */
export function goalLetterText(text) {
  if (!text.startsWith(GOAL_PREFIX)) return null;
  let body = text.slice(GOAL_PREFIX.length).trimEnd();
  if (body.endsWith(GOAL_LETTER_TAIL)) body = body.slice(0, body.length - GOAL_LETTER_TAIL.length).trimEnd();
  return body;
}

/**
 * 续跑信：`【目标续跑 NN】目标没结束，剩 N 步，下一步：……。接着做；……`。返回编号、剩几步、下一步（认不出的是 null）。不是续跑信返回 null。
 * @param {string} text
 * @returns {{ n: number, left: number | null, next: string | null } | null}
 */
export function parseResume(text) {
  const m = /^【目标续跑 (\d+)】/.exec(text);
  if (m === null) return null;
  const rest = text.slice(m[0].length);
  const left = /剩 (\d+) 步/.exec(rest);
  const next = /下一步：(.*?)。接着做/s.exec(rest);
  return { n: Number(m[1]), left: left ? Number(left[1]) : null, next: next ? next[1] ?? null : null };
}

const STATUS_WORDS = /** @type {Record<string, Step["status"]>} */ ({ todo: "todo", now: "now", done: "done", pending: "todo", inprogress: "now", completed: "done" });

/**
 * `todo` 调用的参数里的清单。工具容忍别家的写法（字符串步骤、别的状态词、整个是 JSON 字符串），这里也认；认不出是 null。
 * @param {Record<string, unknown>} args
 * @returns {{ text: string, status: Step["status"] }[] | null}
 */
export function stepsOfArgs(args) {
  let list = args["steps"];
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(list)) return null;
  /** @type {{ text: string, status: Step["status"] }[]} */
  const out = [];
  for (const it of list) {
    if (typeof it === "string") out.push({ text: it, status: "todo" });
    else if (it && typeof it === "object" && typeof it.text === "string") {
      const w = typeof it.status === "string" ? STATUS_WORDS[it.status.toLowerCase().replace(/[\s_-]/g, "")] : undefined;
      out.push({ text: it.text, status: w ?? "todo" });
    }
  }
  return out;
}

/**
 * 这一次 `todo` 比上一次清单改了什么。按步骤文字对：上次没有的是新加（`new`），变成做完的是 `done`，变成在做的是 `now`。
 * 没有上一次（或上一次是空的）是 `fresh`：整份是新写的，不列小牌，写“写下 N 步”。
 * @param {{ text: string, status: Step["status"] }[] | null} prev
 * @param {{ text: string, status: Step["status"] }[]} next
 * @returns {{ fresh: boolean, chips: { k: "done" | "now" | "new", i: number, text: string }[], removed: number, done: number, total: number }}
 */
export function todoDiff(prev, next) {
  const done = next.filter((s) => s.status === "done").length;
  if (prev === null || prev.length === 0) return { fresh: true, chips: [], removed: 0, done, total: next.length };
  /** @type {{ k: "done" | "now" | "new", i: number, text: string }[]} */
  const chips = [];
  const used = new Set();
  next.forEach((s, i) => {
    const j = prev.findIndex((p, x) => !used.has(x) && p.text === s.text);
    if (j < 0) {
      chips.push({ k: "new", i, text: s.text });
      return;
    }
    used.add(j);
    const was = prev[j]?.status;
    if (s.status === "done" && was !== "done") chips.push({ k: "done", i, text: s.text });
    else if (s.status === "now" && was !== "now") chips.push({ k: "now", i, text: s.text });
  });
  return { fresh: false, chips, removed: prev.length - used.size, done, total: next.length };
}

/**
 * 三个工具的调用，给工具条用的视图（`Call.goal`）。`status` 是这次调用的状态，`last` 是上一次成功的清单。
 * 返回视图（不是这三个工具是 null）和新的“上一次成功的清单”：只有成功的 `todo` 才更新它。
 * 按工具名认：这三个名字是工具库（`extras/tools/`）定的；参数读调用的 `arguments`，结果文字不解析。
 * @typedef {{ kind: "todo", failed: boolean, label: string, fresh: boolean, chips: { k: "done" | "now" | "new", i: number, text: string }[], removed: number, done: number, total: number, steps: { text: string, status: Step["status"] }[] }
 *   | { kind: "goalSet", failed: boolean, label: string, text: string, steps: number | null }
 *   | { kind: "goalEnd", failed: boolean, label: string, result: "done" | "blocked" | null, reason: string }} CallGoal
 * @param {string} name
 * @param {Record<string, unknown>} args
 * @param {string} status
 * @param {{ text: string, status: Step["status"] }[] | null} last
 * @returns {{ view: CallGoal | null, last: { text: string, status: Step["status"] }[] | null }}
 */
export function goalCallView(name, args, status, last) {
  const failed = status !== "ok" && status !== "pending";
  if (name === "todo") {
    const steps = stepsOfArgs(args);
    if (steps === null) return { view: { kind: "todo", failed: true, label: "", fresh: false, chips: [], removed: 0, done: 0, total: 0, steps: [] }, last };
    const d = todoDiff(last, steps);
    const label = d.fresh ? (steps.length === 0 ? "清空清单" : `写下 ${steps.length} 步`) : "";
    return { view: { kind: "todo", failed, label, steps, ...d }, last: status === "ok" ? steps : last };
  }
  if (name === "goal_set") {
    const text = typeof args["text"] === "string" ? args["text"] : "";
    const n = last && last.length > 0 ? last.length : null;
    return { view: { kind: "goalSet", failed, label: n === null ? "设目标" : `设目标 · 写下 ${n} 步`, text, steps: n }, last };
  }
  if (name === "goal_end") {
    const r = args["result"] === "done" || args["result"] === "blocked" ? args["result"] : null;
    const reason = typeof args["reason"] === "string" ? args["reason"] : "";
    return { view: { kind: "goalEnd", failed, label: r === "blocked" ? "结束目标：需要你" : r === "done" ? "结束目标：完成" : "结束目标", result: r, reason }, last };
  }
  return { view: null, last };
}

/** 停在半路那一行的文字。`k`、`n` 是清单上做完几步、共几步，不知道是 null。 @param {{ k: number | null, n: number | null }} h */
export function haltText(h) {
  return h.k !== null && h.n !== null ? `这一轮正常结束，目标停在 ${h.k}/${h.n}，它没结束目标` : "这一轮正常结束，目标没结束";
}

/**
 * 续跑行右边的话。上一轮有动作：“上一轮停在 k/n，目标没结束，剩 N 步”；没有：“没有动作的续跑 i/3”。
 * @param {{ idle: boolean, idleRun: number, from: { k: number, n: number } | null, left: number | null }} r
 */
export function resumeText(r) {
  if (r.idle) return `没有动作的续跑 ${r.idleRun}/${IDLE_LIMIT}`;
  const head = r.from ? `上一轮停在 ${r.from.k}/${r.from.n}，目标没结束` : "目标没结束";
  return r.left === null ? head : `${head}，剩 ${r.left} 步`;
}

/**
 * 清单上做完几步、共几步。
 * @param {{ status: string }[] | null} steps
 * @returns {{ k: number, n: number } | null}
 */
export function progressOf(steps) {
  return steps === null ? null : { k: steps.filter((s) => s.status === "done").length, n: steps.length };
}

// ---------- 摘要 ----------

/**
 * 进程栏、铭牌用的摘要。没有目标（只有清单）或收起了是 null。
 * `line` 是进程栏“在做什么”那行：进行中“目标 03 · 在做的那一步”（03 是那一步的序号，摘要没给序号就不写），结束了“目标结束 · 需要你 · 理由的开头”。
 * @param {GoalSummary | undefined | null} s
 * @returns {{ state: "run" | "ended", kind: EndKind | null, word: string, by: "user" | "model" | null, done: number, total: number, step: string | null, stepN: number | null, resumes: number, idleRuns: number, line: string } | null}
 */
export function briefOf(s) {
  if (!s || s.text === undefined || s.cleared) return null;
  const end = s.status === "ended" ? s.end : undefined;
  const state = end ? "ended" : "run";
  const base = { by: s.by ?? null, done: s.stepsDone, total: s.stepsTotal, step: s.step, stepN: s.stepN ?? null, resumes: s.resumes, idleRuns: s.idleRuns };
  if (end) return { state, kind: end.kind, word: KINDS[end.kind].word, ...base, line: clip(`目标结束 · ${KINDS[end.kind].word} · ${plainFirstLine(end.reason)}`, 60) };
  return { state, kind: null, word: "进行中", ...base, line: clip(`目标${s.step !== null && s.stepN != null ? ` ${pad2(s.stepN)}` : ""} · ${s.step ?? plainFirstLine(s.text)}`, 60) };
}

/**
 * 通知用的钥匙：没有目标 `none`，进行中 `run`，结束了 `ended:<结束时刻>`（接着跑再结束，时刻不同，算新的一次）。
 * @param {Pick<GoalSummary, "text" | "status" | "end"> | undefined | null} s
 */
export function goalKey(s) {
  if (!s || s.text === undefined) return "none";
  if (s.status === "ended" && s.end) return `ended:${s.end.at}`;
  return "run";
}

// ---------- 结束卡 ----------

/**
 * 目标结束的结算卡（消息流里的一条）。数据全来自目标文件：桥结束的目标消息里没有痕迹，模型结束的也以文件为准，六种走同一条路。
 * 位置按时刻：排在时间戳不晚于结束时刻的最后一条消息后面（`seq` 是它的序号加 0.5）；结束时刻早于这一段的第一条消息的，属于更早的段，不插。
 * 返回新数组，不改传进来的（`itemsOf` 的结果是缓存的，只读）。
 * @typedef {{ kind: "goalEnd", seq: number, ts: number, endKind: EndKind, by: "model" | "ui" | "user", reason: string, text: string, setBy: "user" | "model" | null, setAt: number | null, done: number, total: number, resumes: number, ms: number | null }} GoalEndItem
 * @param {readonly any[]} items `itemsOf(messages, base)` 的结果
 * @param {GoalFile | null | undefined} goal
 * @param {readonly { timestamp: number }[]} messages 同一段的消息
 * @param {number} [base]
 * @returns {any[]}
 */
export function withGoalEnd(items, goal, messages, base = 0) {
  if (!goal || goal.status !== "ended" || !goal.end) return /** @type {any[]} */ (items);
  const end = goal.end;
  let anchor = -1;
  messages.forEach((m, i) => {
    if (m.timestamp <= end.at) anchor = i;
  });
  if (anchor < 0) return /** @type {any[]} */ (items);
  const seq = anchor + base + 0.5;
  /** @type {GoalEndItem} */
  const card = {
    kind: "goalEnd",
    seq,
    ts: end.at,
    endKind: end.kind,
    by: KINDS[end.kind].by,
    reason: end.reason,
    text: goal.text ?? "",
    setBy: goal.by ?? null,
    setAt: goal.at ?? null,
    done: goal.steps.filter((s) => s.status === "done").length,
    total: goal.steps.length,
    resumes: goal.resumes.length,
    ms: goal.at === undefined ? null : Math.max(0, end.at - goal.at),
  };
  const at = items.findIndex((x) => (x.kind === "fold" ? x.from : x.seq) > seq);
  return at < 0 ? [...items, card] : [...items.slice(0, at), card, ...items.slice(at)];
}

/**
 * 理由的版式：第一句大字，其余列表；需要你、出错、卡住的整段中字（`whole`）。
 * @param {EndKind} kind @param {string} reason
 * @returns {{ whole: boolean, lead: string, rest: string[] }}
 */
export function reasonLayout(kind, reason) {
  const lines = reason.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
  const whole = kind === "blocked" || kind === "error" || kind === "stuck";
  if (whole) return { whole, lead: lines.join("\n"), rest: [] };
  return { whole, lead: lines[0] ?? "", rest: lines.slice(1).map((l) => l.replace(/^(?:[-*+]\s+|\d{1,3}[.)]\s+)/, "")) };
}

// ---------- 界面用的视图（目标条、铭牌、进程栏、写信框、目标页） ----------

/** 设目标的信最多这么多字（`extras/tools/goal_ops.ts` 的 `GOAL_CHARS`，`test/extras/gui/goal-lib.test.ts` 对着它查）。 */
export const GOAL_CHARS = 600;

/** 谁设的：`user` 你，`model` 它。 @param {"user" | "model" | null | undefined} by */
export const setterWord = (by) => (by === "model" ? "它" : "你");

/**
 * 目标条的键：进行中是 `RUN_KEYS`，结束了是 `endKeys`。每个键带图标名（`ui/common.js` 的 `Icon`）、是不是主键（黄）和悬停说明。
 * 目标条、结束卡、目标页用同一份。
 * @param {EndKind | null} kind 没结束是 null
 * @returns {{ act: "edit" | "end" | "resume" | "reply" | "collapse", label: string, icon: "pen" | "stop" | "re" | "play" | "arrow" | "down", pri: boolean, title: string }[]}
 */
export function barKeys(kind) {
  if (kind === null) return RUN_KEYS.map((k) => (k.act === "end" ? { act: "end", label: k.label, icon: "stop", pri: false, title: "结束目标，不再续跑。这一轮照常做完" } : { act: "edit", label: k.label, icon: "pen", pri: false, title: "写信框换成设目标，原文填进去" }));
  return endKeys(kind).map((k) => {
    switch (k.act) {
      case "resume":
        return { act: "resume", label: k.label, icon: kind === "done" ? "re" : "play", pri: kind === "stuck" || kind === "error", title: kind === "done" ? "没做完，接着跑" : "寄一封续跑信，接着跑" };
      case "reply":
        return { act: "reply", label: k.label, icon: "arrow", pri: true, title: "回它的话，目标就接着跑" };
      case "edit":
        return { act: "edit", label: k.label, icon: "pen", pri: false, title: "写信框换成设目标，原文填进去" };
      case "collapse":
        return { act: "collapse", label: k.label, icon: "down", pri: false, title: "收起目标条。目标文件留着，步骤清单还在" };
    }
  });
}

/**
 * 目标条（和目标页）要画的东西，从整份目标算。没有目标、只有清单、收起了是 null。
 * `doing` 是中块第二行的“在做”：`step` 在做的那一步，`next` 没有在做的、下一件待做的，`wrap` 步骤都做完了还没结束，`plan` 还没写步骤。
 * `cells` 一步一格：`d` 做完，`n` 在做，空串没做。
 * @param {GoalFile | null | undefined} file
 */
export function barOf(file) {
  if (!file || file.text === undefined || file.cleared === true) return null;
  const end = file.status === "ended" ? file.end : undefined;
  const steps = file.steps;
  const done = steps.filter((s) => s.status === "done").length;
  const nowAt = steps.findIndex((s) => s.status === "now");
  const todoAt = steps.findIndex((s) => s.status === "todo");
  const at = nowAt >= 0 ? nowAt : todoAt;
  /** @type {{ kind: "step" | "next", no: number, text: string } | { kind: "wrap" } | { kind: "plan" }} */
  const doing = at >= 0 ? { kind: nowAt >= 0 ? "step" : "next", no: at + 1, text: steps[at]?.text ?? "" } : steps.length > 0 ? { kind: "wrap" } : { kind: "plan" };
  const kind = end ? end.kind : null;
  return {
    state: /** @type {"run" | "ended"} */ (end ? "ended" : "run"),
    kind,
    word: end ? KINDS[end.kind].word : "进行中",
    by: file.by ?? "user",
    at: file.at ?? null,
    endAt: end ? end.at : null,
    text: file.text,
    reason: end ? end.reason : null,
    reasonBy: end ? KINDS[end.kind].by : null,
    done,
    total: steps.length,
    steps,
    doing,
    cells: steps.map((s) => (s.status === "done" ? "d" : s.status === "now" ? "n" : "")),
    resumes: file.resumes.length,
    idleRuns: file.idleRuns,
    keys: barKeys(kind),
  };
}

/**
 * 目标条左块最后一行：进行中写“已跑 N 分钟 · 你 14:02 设的”，结束了写“14:30 结束 · 用时 28 分钟”。
 * `now` 是页面时钟，`clock` 把毫秒数写成 `HH:MM`（要换成页面时钟的由调用方做），`span` 把毫秒数写成时长。
 * @param {NonNullable<ReturnType<typeof barOf>>} b
 * @param {{ now: number, clock: (ts: number) => string, span: (ms: number) => string }} f
 */
export function barMeta(b, f) {
  const at = b.at;
  if (b.state === "ended" && b.endAt !== null) return at === null ? `${f.clock(b.endAt)} 结束` : `${f.clock(b.endAt)} 结束 · 用时 ${f.span(b.endAt - at)}`;
  return at === null ? "进行中" : `已跑 ${f.span(f.now - at)} · ${setterWord(b.by)} ${f.clock(at)} 设的`;
}

/** 步骤数的写法：有步骤写“3/7”，还没写步骤写“–”。 @param {number} done @param {number} total */
export const fracText = (done, total) => (total > 0 ? `${done}/${total}` : "–");

/**
 * 铭牌上的“目标”牌：进行中写几步做完（没有步骤写“进行中”），结束了写种类；出错是橙底（`warn`）。没有目标是 null。
 * @param {ReturnType<typeof briefOf>} b
 * @returns {{ text: string, warn: boolean } | null}
 */
export function plateOf(b) {
  if (!b) return null;
  if (b.state === "ended") return { text: b.word, warn: b.kind === "error" };
  return { text: b.total > 0 ? `${b.done}/${b.total}` : "进行中", warn: false };
}

/** 一行里最多画这么多格，再多只写数字。 */
export const MARK_CELLS_MAX = 8;

/**
 * 进程栏上的小标：进行中画几个小格加“2/7”；结束了写种类，完成变淡、画满格。没有目标是 null。
 * 摘要里只有做完几步、有没有正在做的，所以格子是“前面做完的，一格在做，后面没做”，不一定是清单里的真实顺序。
 * @param {ReturnType<typeof briefOf>} b
 * @returns {{ cls: string, title: string, cells: ("d" | "n" | "")[], text: string } | null}
 */
export function markOf(b) {
  if (!b) return null;
  const title = `目标 ${b.word}`;
  const cellsFor = (/** @type {boolean} */ full) => (b.total > 0 && b.total <= MARK_CELLS_MAX ? Array.from({ length: b.total }, (_, i) => (i < b.done || full ? "d" : i === b.done && b.step !== null ? "n" : "")) : []);
  if (b.state === "run") return { cls: "gm", title, cells: /** @type {("d" | "n" | "")[]} */ (cellsFor(false)), text: b.total > 0 ? `${b.done}/${b.total}` : "进行中" };
  if (b.kind === "done") return { cls: "gm end k-done", title, cells: /** @type {("d" | "n" | "")[]} */ (cellsFor(true)), text: b.total > 0 ? `${b.total}/${b.total}` : b.word };
  return { cls: `gm end k-${b.kind}`, title, cells: [], text: b.word };
}

/** “它需要你”时的理由第一行（写信框顶上的预告）。不是需要你结束的是 null。 @param {GoalSummary | undefined | null} s */
export function blockedReason(s) {
  if (!s || s.status !== "ended" || !s.end || s.end.kind !== "blocked") return null;
  return plainFirstLine(s.end.reason);
}

/** 铭牌“停止”键的说明。有目标在进行时写明目标会以“被停止”结束（gui.md 5.1）。 @param {ReturnType<typeof briefOf>} b */
export function stopTitle(b) {
  return b && b.state === "run" ? "Ctrl+. 按两次。目标正在进行：它跟着以“被停止”结束，不再续跑" : "Ctrl+. 按两次";
}

/** 按 Ctrl+. 第一次的提示。 @param {ReturnType<typeof briefOf>} b */
export function stopToast(b) {
  return b && b.state === "run" ? "再按一次 Ctrl+. 停止这一轮，目标会以“被停止”结束" : "再按一次 Ctrl+. 停止这一轮";
}

/**
 * 写信框的“设目标”档：墨井底行、寄出键、占位。已有进行中的目标时是“换目标”。
 * @param {boolean} live 有进行中的目标
 */
export function goalDock(live) {
  return {
    tab: live ? "换目标" : "设目标",
    token: "GOAL",
    line: live ? "换掉现在的目标。步骤清单留着，它会按新目标重排" : "寄出后你就可以走开：它一直做到自己结束目标，结束时写理由、发通知",
    go: live ? "换目标" : "设目标",
    placeholder: "写下要它一直做到完成的事。写清楚“做到什么程度算完”…",
  };
}

/**
 * 写信档（寄信）的墨井底行和占位，按目标改写。`k` 是 `fateOf` 的种类，`line` 是它原来的话。
 * 没有目标、或是出错/带说明的（`err`、`note`），话不变。
 * @param {"idle" | "run" | "err" | "note"} k
 * @param {string} line
 * @param {ReturnType<typeof briefOf>} b
 * @returns {{ line: string, placeholder: string | null }}
 */
export function letterFate(k, line, b) {
  if (!b) return { line, placeholder: null };
  const live = b.state === "run";
  if (k === "run") return { line: live ? "排进队，下个安全点并进这一轮；不打断目标" : line, placeholder: null };
  if (k !== "idle") return { line, placeholder: null };
  if (b.kind === "blocked") return { line: "立即开始新一轮。这是回它的话：目标接着跑", placeholder: "回它的话，目标会接着跑…" };
  return { line: live ? "立即开始新一轮；目标照常续跑" : "立即开始新一轮；目标已结束，不续跑", placeholder: null };
}

/** 结束卡的“说明”（键旁边的灰字）：需要你时写回它的话会怎样，别的没有。 @param {EndKind} kind */
export function endHint(kind) {
  return kind === "blocked" ? "回它的话，目标就接着跑。" : "";
}

/**
 * 目标页“自动续跑”一行的话。`idle` 是那次续跑时连续没有动作的次数（0 是上一轮有动作）。
 * @param {number} idle
 */
export function resumeLine(idle) {
  return idle > 0 ? `上一轮没有动作（连续第 ${idle} 次）` : "上一轮有动作，接着做";
}

/** 续跑信寄出后，桥才在目标文件里记一笔；信的时间戳到记录之间一般几秒，隔太久就当对不上（目标换过、编号重来）。 */
const RESUME_MATCH_MS = 60_000;

/**
 * 续跑行“有没有动作”以目标文件为准（用户点“接着跑”会清零，段里累计的会错）。第 n 封信对应 `resumes[n-1]`；对不上返回 null，退回按段累计的算法。
 * @param {{ resumes?: { at: number, idle: number }[] } | null | undefined} file
 * @template {{ n: number, ts: number }} T
 * @param {T} item
 * @returns {(T & { idle: boolean, idleRun: number }) | null}
 */
export function resumeFact(file, item) {
  const r = file?.resumes?.[item.n - 1];
  if (!r || r.at < item.ts || r.at - item.ts > RESUME_MATCH_MS) return null;
  return { ...item, idle: r.idle > 0, idleRun: r.idle };
}
