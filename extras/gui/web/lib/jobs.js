// @ts-check
// 任务（D117）的纯函数：认通知、认放手的结果，一律看内核写在消息上的 `tau`，不看文字前缀。
// 库里旧段的完成通知（带 `[后台任务 …]` 前缀的用户的信）是另一回事：只为旧段，由 `lib/messages.js` 的 `bgName` 认。
import { formatAgo, formatElapsed } from "./format.js";
import { itemsOf } from "./messages.js"; // 和 messages.js 互相导入：都只在函数里用，没有顶层依赖

/**
 * 任务结束的通知（内核写的用户消息，不是信）带的 `tau.jobs`；不是通知返回 null。
 * 换段后的第一条也会带着 `jobs`（旧段的通知并进来），它不是通知，所以排除。
 * @param {any} m
 * @returns {{ n: number, command: string, outcome: string, code?: number, ms?: number }[] | null}
 */
export function noticeJobs(m) {
  if (m?.role !== "user" || m.tau?.handoff === true) return null;
  const jobs = m.tau?.jobs;
  return Array.isArray(jobs) && jobs.length > 0 ? jobs : null;
}

/**
 * 工具结果带的 `tau.job`：`running` 是 bash 放了手（命令成了任务 n），`ended` 是这个结果结束了任务 n（job_wait 接住的，或 bash 等到了结束）。没有或不合格返回 null。
 * @param {any} m
 * `own`：这是启动任务 n 的那次 bash 调用自己的结果（内核写的事实）；job_wait、job_stop 的结果没有。
 * @returns {{ n: number, state: "running" | "ended", own?: true } | null}
 */
export function resultJob(m) {
  const j = m?.role === "toolResult" ? m.tau?.job : null;
  if (!j || !Number.isSafeInteger(j.n) || (j.state !== "running" && j.state !== "ended")) return null;
  return { n: j.n, state: j.state, ...(j.own === true ? { own: true } : {}) };
}

/**
 * 正在等的那次工具调用的副作用编号：进程在等工具时，是投影阶段的 `n`（D117）；别的阶段、旧服务没给 `n` 时 null。
 * 等的是 bash 时它就是这条命令的任务号，输出在 `<n>.log`。不在这里猜调用是不是 bash：编号进程内唯一，
 * 不是 bash 就没有这个文件，桥的 `job/read` 回 404。按名字猜会和内核解析工具名的规则走岔。
 * @param {{ phase?: { tag?: string, n?: number, [k: string]: unknown } } | null | undefined} self 投影的 `self`
 * @returns {number | null}
 */
export function waitingJob(self) {
  const ph = self?.phase;
  return ph?.tag === "awaitingTool" && Number.isSafeInteger(ph.n) ? /** @type {number} */ (ph.n) : null;
}

/**
 * 一条助手消息的调用里第一个还没有结果的下标，没有是 -1。内核一次只跑一个调用，就是这一个（`effectOf`）；
 * 它后面没有结果的是排队中，还没开始。界面上“哪条在跑”、任务表里“正在等的是哪条”都用它。
 * @param {readonly { result: unknown }[]} calls
 * @returns {number}
 */
export function firstPendingIndex(calls) {
  return calls.findIndex((c) => c.result === null);
}

/**
 * 进程的 `createdAt`，也就是任务目录名 `<进程 ID>.<createdAt>` 里的那一段：投影的 `now - self.age`，整数，精确。算不出来返回 null。
 * @param {{ now?: number, self?: { age?: number } }} projection
 * @returns {number | null}
 */
export function jobsCreatedAt(projection) {
  const t = (projection?.now ?? NaN) - (projection?.self?.age ?? NaN);
  return Number.isSafeInteger(t) && t >= 0 ? t : null;
}

// ---- 任务表（任务视图的数据）----
// 三样合成一张按任务号的表：投影的 `self`（在跑的）、`job/list`（磁盘上的）、已读的消息（通知、结果、调用）。
// 吃原始消息而不是条目：通知的 `tau.jobs`（命令、结果、用时）条目里没有。调用的配对仍走 `itemsOf`，和消息流一致。

/** @typedef {{ n: number, size: number, mtime: number, exit: number | null }} DiskJob `job/list` 的一项 */
/** @typedef {{ status: "exited", code: number | null } | { status: "stopped" } | { status: "lost" }} JobOutcome */
/** @typedef {"waiting" | "released" | "stopping" | "ended"} JobState */
/**
 * @typedef {{
 *   n: number, state: JobState, command: string | null, age: number | null,
 *   outcome: JobOutcome | null, ms: number | null, size: number | null, mtime: number | null,
 *   hasFile: boolean, callSeq: number | null, callId: string | null,
 * }} JobRow
 */

/**
 * 结果的类型：通知的 `outcome` 字符串变成 `JobOutcome`；不认识返回 null。
 * @param {{ outcome: string, code?: number }} j
 * @returns {JobOutcome | null}
 */
function outcomeOfNotice(j) {
  if (j.outcome === "exited") return { status: "exited", code: Number.isSafeInteger(j.code) ? /** @type {number} */ (j.code) : null };
  if (j.outcome === "stopped") return { status: "stopped" };
  if (j.outcome === "lost") return { status: "lost" };
  return null;
}

/**
 * 启动任务的调用：只认结果带 `own` 的那次调用（内核的事实）。启动它的 bash 不在已读的消息里（换段后、只读了预览）就没有这个号。
 * @param {readonly import("./messages.js").Item[]} items
 * @returns {Map<number, { seq: number, id: string, command: string | null }>}
 */
export function jobStarts(items) {
  /** @type {Map<number, { seq: number, id: string, command: string | null }>} */
  const out = new Map();
  for (const it of items) {
    if (it.kind !== "assistant") continue;
    for (const c of it.calls) {
      const j = c.result?.job;
      if (j?.own === true && !out.has(j.n)) out.set(j.n, { seq: it.seq, id: c.id, command: typeof c.args["command"] === "string" ? c.args["command"] : null });
    }
  }
  return out;
}

/** @type {WeakMap<readonly import("./messages.js").Item[], Map<number, { seq: number, id: string, command: string | null }>>} */
const startsCache = new WeakMap();

/**
 * `jobStarts` 按条目数组缓存：同一个数组回同一个结果对象（`itemsOf` 的结果不变就不重算，消息行靠它判断要不要重画）。条目只读。
 * @param {readonly import("./messages.js").Item[]} items
 */
export function jobStartsOf(items) {
  let hit = startsCache.get(items);
  if (!hit) {
    hit = jobStarts(items);
    startsCache.set(items, hit);
  }
  return hit;
}

/**
 * 任务表，任务号从大到小，一个号一行。
 * 状态：投影说在跑就是在跑（哪怕磁盘上已有退出码）；`waiting` 还要磁盘清单里有这个号（不是 bash 的调用没有任务文件）；其余是 `ended`。
 * 命令：在跑的取投影；否则取通知；否则取启动它的调用的 `args.command`（命令条用的同一个取法，字符串才算）。
 * 结果：先通知，再磁盘退出码，磁盘有文件没退出码又不在跑是 `lost`，都没有 null。消息里已有它 `ended` 的结果、磁盘清单还没有退出码时是 null（刚跑完，清单是旧的）。
 * 只在消息里见过“放手”、磁盘上没有、投影也不在跑的任务，不出行（没有事实说它在跑或结束了）。
 * @param {import("./types.js").Self | null | undefined} self 投影的 `self`
 * @param {readonly DiskJob[] | null} disk `job/list` 的结果；还没读到是 null
 * @param {readonly import("./types.js").Message[]} messages 已读的消息；`base` 是第一条在段里的序号
 * @param {number} [base]
 * @returns {JobRow[]}
 */
export function jobTable(self, disk, messages, base = 0) {
  const items = itemsOf(messages, base);
  const onDisk = new Map((disk ?? []).map((d) => [d.n, d]));
  const live = new Map((self?.jobs ?? []).map((j) => [j.n, j]));
  const wn = waitingJob(self ?? null);
  const waitN = disk !== null && wn !== null && onDisk.has(wn) && !live.has(wn) ? wn : null;

  const callOf = jobStarts(items);
  /** @type {Set<number>} */
  const endedByResult = new Set();
  /** @type {{ seq: number, id: string, command: string | null } | null} */
  let pending = null;
  for (const it of items) {
    if (it.kind !== "assistant") continue;
    pending = null;
    const head = it.calls[firstPendingIndex(it.calls)];
    if (head) pending = { seq: it.seq, id: head.id, command: typeof head.args["command"] === "string" ? head.args["command"] : null };
    for (const c of it.calls) if (c.result?.job?.state === "ended") endedByResult.add(c.result.job.n);
  }

  /** @type {Map<number, { n: number, command: string, outcome: string, code?: number, ms?: number }>} */
  const notice = new Map();
  for (const m of messages) for (const j of noticeJobs(m) ?? []) notice.set(j.n, j);

  const ns = new Set([...live.keys(), ...onDisk.keys(), ...endedByResult, ...notice.keys()]);
  if (waitN !== null) ns.add(waitN);

  /** @type {JobRow[]} */
  const rows = [];
  for (const n of [...ns].sort((a, b) => b - a)) {
    const d = onDisk.get(n);
    const lj = live.get(n);
    const nt = notice.get(n);
    const call = waitN === n && pending ? pending : (callOf.get(n) ?? null);
    /** @type {JobState} */
    const state = lj ? (lj.stopping ? "stopping" : "released") : waitN === n ? "waiting" : "ended";
    /** @type {JobOutcome | null} */
    let outcome = null;
    if (state === "ended") {
      if (nt) outcome = outcomeOfNotice(nt);
      else if (d && typeof d.exit === "number") outcome = { status: "exited", code: d.exit };
      else if (d && !endedByResult.has(n)) outcome = { status: "lost" }; // 结果里已说它结束了、磁盘清单还是旧的：不知道，不算 lost
    }
    rows.push({
      n,
      state,
      command: lj ? lj.command : (nt?.command ?? call?.command ?? null),
      age: lj ? lj.age : null,
      outcome,
      ms: state === "ended" && nt && typeof nt.ms === "number" ? nt.ms : null,
      size: d ? d.size : null,
      mtime: d ? d.mtime : null,
      hasFile: d !== undefined,
      callSeq: call ? call.seq : null,
      callId: call ? call.id : null,
    });
  }
  return rows;
}

/**
 * 在跑的那几行，任务坞的顺序：等待中的在前，再是已放手的（含结束中；号大的在前）。
 * @param {readonly JobRow[]} rows
 * @returns {JobRow[]}
 */
export function runningRows(rows) {
  const w = rows.filter((r) => r.state === "waiting");
  const r = rows.filter((x) => x.state === "released" || x.state === "stopping").sort((a, b) => b.n - a.n);
  return [...w, ...r];
}

/**
 * 一行是不是失败：退出码不是 0，或没留下退出码。被结束不算失败。
 * @param {JobRow} r
 */
export function jobFailed(r) {
  const o = r.outcome;
  return r.state === "ended" && o !== null && ((o.status === "exited" && o.code !== null && o.code !== 0) || o.status === "lost");
}

/**
 * 计数。`released` 含结束中的；`running` 是 `waiting + released`。
 * @param {readonly JobRow[]} rows
 */
export function jobCounts(rows) {
  const waiting = rows.filter((r) => r.state === "waiting").length;
  const released = rows.filter((r) => r.state === "released" || r.state === "stopping").length;
  const ended = rows.filter((r) => r.state === "ended").length;
  return { running: waiting + released, waiting, released, ended, failed: rows.filter(jobFailed).length };
}

/**
 * 结果的中文标签：退出码 N / 被结束 / 没留下退出码。没有结果是空串。
 * @param {JobOutcome | null} o
 */
export function outcomeLabel(o) {
  if (o === null) return "";
  if (o.status === "stopped") return "被结束";
  if (o.status === "lost") return "没留下退出码";
  return o.code === null ? "已退出" : `退出码 ${o.code}`;
}

/**
 * 状态的中文标签：等待中 / 已放手 / 结束中。已结束的是空串（看结果的标签）。
 * @param {JobState} s
 */
export function stateLabel(s) {
  return s === "waiting" ? "等待中" : s === "released" ? "已放手" : s === "stopping" ? "结束中" : "";
}

/**
 * 通知卡的标题：任务 n 结束 · 退出码 N · 用时 2 分 08 秒（用时格式同 `formatElapsed`；没有 `ms` 不写）。
 * @param {{ n: number, outcome: string, code?: number, ms?: number }} j 通知 `tau.jobs` 的一项
 */
export function noticeTitle(j) {
  const o = outcomeOfNotice(j);
  const parts = [`任务 ${j.n} 结束`];
  if (o) parts.push(outcomeLabel(o));
  if (typeof j.ms === "number") parts.push(`用时 ${formatElapsed(j.ms)}`);
  return parts.join(" · ");
}

/**
 * 通知这一项算不算失败：退出码不是 0，或没留下退出码。
 * @param {{ outcome: string, code?: number }} j
 */
export function noticeFailed(j) {
  return (j.outcome === "exited" && Number.isSafeInteger(j.code) && j.code !== 0) || j.outcome === "lost";
}

/**
 * 项目任务页：一组进程的 `self`，列出各自已放手、还在跑的任务。进程按给的顺序，同一个进程里号大的在前。
 * @param {readonly (import("./types.js").Self | null | undefined)[]} selves
 * @returns {{ process: string, n: number, command: string, age: number, stopping: boolean }[]}
 */
export function projectJobs(selves) {
  return selves.flatMap((s) => (s?.jobs ?? []).slice().sort((a, b) => b.n - a.n).map((j) => ({ process: s?.id ?? "", n: j.n, command: j.command, age: j.age, stopping: j.stopping === true })));
}

// ---- 任务视图的显示用的小函数（纯函数，时间由调用方传入）----

/** 任务页“已结束”最多列这么多个。 */
export const ENDED_MAX = 30;

/**
 * 任务页要列的行：已结束的只列任务文件还在的（文件留 7 天，清掉的不再列出）；磁盘清单还没读到时不列已结束的（没法知道文件在不在）。
 * @param {readonly JobRow[]} rows
 * @param {boolean} loaded 磁盘清单读到了
 * @returns {JobRow[]}
 */
export function pageRows(rows, loaded) {
  return rows.filter((r) => r.state !== "ended" || (loaded && r.hasFile));
}

/**
 * 命令的第一行，去掉行尾的续行反斜杠。没有命令是空串。
 * @param {string | null} command
 */
export function commandFirstLine(command) {
  if (command === null) return "";
  return (command.split("\n")[0] ?? "").replace(/\s*\\$/, "");
}

/**
 * 一行任务现在跑了多久（毫秒）。已放手的：投影给的时长加上收到它以后又过的时间；等待中的：从那次调用发出算起；
 * 已结束的：通知给的用时。算不出（没有来源）是 null。
 * @param {JobRow} row
 * 等待中的从 `startedAt`（投影 `self.since`：进程开始这一次工具调用的时刻）算起；没有它（老服务）退回 `waitingSince`。
 * @param {{ now: number, seenAt: number | null, waitingSince: number | null, startedAt?: number | null }} at 页面的现在；页面收到这份投影的时刻；等待中的调用发出的时刻；这一次工具调用开始的时刻（都是页面时钟）
 * @returns {number | null}
 */
export function jobElapsed(row, at) {
  if (row.state === "released" || row.state === "stopping") return row.age === null ? null : row.age + Math.max(0, at.seenAt === null ? 0 : at.now - at.seenAt);
  if (row.state === "waiting") {
    const from = at.startedAt ?? at.waitingSince;
    return from === null ? null : Math.max(0, at.now - from);
  }
  return row.ms;
}

/**
 * 多久前有过输出的文字：没有任务文件或不知道时间是空串，文件空着是“还没有输出”。
 * @param {JobRow} row
 * @param {number | null} agoMs 最后一次写入到现在多久（页面时钟）
 */
export function jobOutputText(row, agoMs) {
  if (!row.hasFile || row.size === null) return "";
  if (row.size === 0) return "还没有输出";
  if (agoMs === null) return "";
  return `${formatAgo(Math.max(0, agoMs))}有输出`;
}

/**
 * 查看器顶上状态块的样子和字：`run` 在跑，`ok` 退出码 0，`bad` 退出码不是 0，`kd` 被结束，`lost` 没留下退出码，`end` 结束了但不知道结果。
 * @param {JobRow} row
 * @returns {{ kind: "run" | "ok" | "bad" | "kd" | "lost" | "end", text: string }}
 */
export function jobStatus(row) {
  if (row.state === "waiting") return { kind: "run", text: "运行中 · 等待中" };
  if (row.state === "released") return { kind: "run", text: "运行中 · 已放手" };
  if (row.state === "stopping") return { kind: "run", text: "结束中" };
  const o = row.outcome;
  if (o === null) return { kind: "end", text: "已结束" };
  if (o.status === "stopped") return { kind: "kd", text: "被结束" };
  if (o.status === "lost") return { kind: "lost", text: "没留下退出码" };
  if (o.code === null) return { kind: "end", text: "已结束" };
  return { kind: o.code === 0 ? "ok" : "bad", text: `已结束 · ${outcomeLabel(o)}` };
}

// ---- 消息流里的命令条和通知卡 ----

/**
 * 一条工具调用在消息流里和任务的关系（只看事实，不看工具名、不看结果文字）。
 * - `waiting`：正在等的那条调用（任务表里 `waiting` 的行，调用 id 和位置都对得上）。
 * - `held`：放手了、还在跑（结果的 `job.state` 是 `running`，任务行是 `released` 或 `stopping`）。
 * - `heldEnded`：放手了、后来结束了（结果说 `running`，行已经 `ended`，或查不到在跑的它）。
 * - `ended`：等到了结束（启动它的调用，结果的 `job.state` 是 `ended`）。
 * - `tag`：别的调用的结果带了这个任务（`job_wait`、`job_stop`，结果没有 `own`）：只多一个任务号小牌，永远不画成整条命令条。
 * 没有关系返回 null：样子照旧。任务表还没读到磁盘清单时（`loaded` 为假），等待中的那条按照旧画。
 * @param {{ id: string, result: { job?: { n: number, state: "running" | "ended", own?: true } } | null }} call
 * @param {number} seq 这条调用所在的助手消息在段里的序号
 * @param {readonly JobRow[]} rows 聚焦进程的任务表
 * @param {boolean} loaded 磁盘清单读到了
 * @param {ReadonlyMap<number, { seq: number, id: string }>} starts `jobStarts` 的结果
 * @returns {{ kind: "waiting" | "held" | "heldEnded" | "ended" | "tag", n: number, row: JobRow | null } | null}
 */
export function callJob(call, seq, rows, loaded, starts) {
  const r = call.result;
  if (r === null) {
    if (!loaded) return null;
    const row = rows.find((x) => x.state === "waiting" && x.callId === call.id && x.callSeq === seq);
    return row ? { kind: "waiting", n: row.n, row } : null;
  }
  const j = r.job;
  if (!j) return null;
  const row = rows.find((x) => x.n === j.n) ?? null;
  const st = starts.get(j.n);
  if (j.own !== true || !st || st.id !== call.id || st.seq !== seq) return { kind: "tag", n: j.n, row };
  if (j.state === "ended") return { kind: "ended", n: j.n, row };
  return { kind: row && (row.state === "released" || row.state === "stopping") ? "held" : "heldEnded", n: j.n, row };
}

/**
 * “看输出”键能不能用：磁盘清单读到了、而这个任务没有文件，才是“输出文件不在了”；没读到前不下结论。
 * @param {JobRow | null} row @param {boolean} loaded
 */
export function fileGone(row, loaded) {
  return loaded && !(row?.hasFile ?? false);
}

/** “跳到调用”不可用、或跳不过去时的提示。 */
export const NO_CALL = "启动它的调用不在已读的消息里";

/**
 * 通知卡上一个任务的“跳到调用”能不能用：任务表里有这一行，并且知道启动它的调用（在已读的消息里）。
 * @param {JobRow | null | undefined} row
 * @returns {boolean}
 */
export function canJump(row) {
  return !!row && row.callId !== null && row.callSeq !== null;
}
