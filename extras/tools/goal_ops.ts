// 用户这边的目标操作（D123，kb-extras 的“目标”）：设、结束、接着跑、收起。`tx goal` 和 HTTP 桥共用。
// 读写都经 goal_store.ts；这里只管顺序和状态检查。不导入 src/。
import { talk } from "./client.ts";
import { attachGoal, continueLetter, detachGoal, emptyGoal, goalDir, goalLetter, goalMdPath, KIND_ZH, reportEnd, updateGoal } from "./goal_store.ts";
import type { Goal } from "./goal_store.ts";

/** 目标原文最多多少字：和 `goal_set` 工具同一个上限。 */
export const GOAL_CHARS = 600;
/** 结束理由最多多少字：和 `goal_end` 工具同一个上限。 */
export const REASON_CHARS = 2000;

/**
 * 能说清楚的失败：`bad` 参数不对，`nope` 没有这个进程，`state` 目标现在的状态不允许这件事。
 * 连不上服务是 `ConnectError`，别的失败是普通 `Error`。
 */
export class GoalError extends Error {
  readonly kind: "bad" | "nope" | "state";
  constructor(kind: "bad" | "nope" | "state", message: string) {
    super(message);
    this.kind = kind;
  }
}

export interface OpOpts {
  pipe: string;
  /** 进程 ID。 */
  pid: string;
  /** 目标目录。桥传 `<home>/extras/goal`；默认 `goalDir()`。 */
  dir?: string;
  /** 毫秒数，测试用；不给就取现在。 */
  now?: number;
}

export interface Attached {
  /** true 是进了待换配置：下一次换段才进系统提示词。 */
  pending: boolean;
  /** 没挂进会话的原因（文件照写了）。 */
  warn?: string;
}

const chars = (s: string): number => Array.from(s).length;

/** 当前步：`now` 那一步，没有就是第一个 `todo`。`k` 从 1 数起。 */
export function currentStep(g: Goal): { k: number; text: string } | null {
  let i = g.steps.findIndex((s) => s.status === "now");
  if (i < 0) i = g.steps.findIndex((s) => s.status === "todo");
  return i < 0 ? null : { k: i + 1, text: g.steps[i]!.text };
}

/** 一行写目标的状态：进行中，或已结束的种类和理由（理由里的换行压成空格）。没有目标返回 null。 */
export function goalStateLine(g: Goal | null): string | null {
  if (g === null || g.text === undefined) return null;
  if (g.status === "ended" && g.end !== undefined) return `目标：已结束 · ${KIND_ZH[g.end.kind]}：${g.end.reason.replace(/\s+/g, " ").trim()}`;
  return "目标：进行中";
}

/** 目标原文的检查：1 到 600 字。 */
export function goalTextError(text: unknown): string | null {
  if (typeof text !== "string" || text.trim() === "") return `目标是空的：写做到什么程度算完，1 到 ${GOAL_CHARS} 个字。`;
  if (chars(text) > GOAL_CHARS) return `目标有 ${chars(text)} 个字，最多 ${GOAL_CHARS} 个。缩短它。`;
  return null;
}

// ---------- 和服务说话 ----------

/** 进程现在的样子：空闲吗，`since` 是多少。没有这个进程抛 `nope`。 */
async function lookup(pipe: string, pid: string): Promise<{ idle: boolean; since?: number }> {
  let rec: any;
  let error: string | undefined;
  await talk(pipe, { op: "inspect", process: pid }, (r) => {
    if (r.type === "error") error = String(r.message);
    else if (r.type === "process") rec = r.process;
    return r.type === "inspected" || r.type === "error";
  });
  if (error !== undefined) throw missing(error);
  if (rec === undefined) throw new Error("读进程记录被中断");
  return { idle: rec.phase?.tag === "idle", ...(typeof rec.since === "number" ? { since: rec.since } : {}) };
}

/** 服务回“没有这个进程”算 `nope`，别的原样。 */
function missing(message: string): Error {
  return message.startsWith("没有这个进程") ? new GoalError("nope", message) : new Error(message);
}

async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof Error && !(e instanceof GoalError) && e.message.startsWith("没有这个进程")) throw missing(e.message);
    throw e;
  }
}

/** 寄一封用户的信，拿到回执才返回。 */
async function send(pipe: string, pid: string, text: string): Promise<void> {
  let error: string | undefined;
  let got = false;
  await talk(pipe, { op: "send", process: pid, text }, (r) => {
    if (r.type === "error") error = String(r.message);
    if (r.type === "receipt") got = true;
    return r.type === "receipt" || r.type === "error";
  });
  if (error !== undefined) throw missing(error);
  if (!got) throw new Error("没有拿到回执");
}

/** 把 md 挂进会话。挂不上不算失败：文件已经写好了，把原因带回去。 */
async function attach(o: OpOpts): Promise<Attached> {
  try {
    const r = await attachGoal(o.pipe, o.pid, goalMdPath(o.pid, o.dir ?? goalDir()));
    return { pending: r.changed && r.pending };
  } catch (e) {
    return { pending: false, warn: `没挂进会话：${e instanceof Error ? e.message : String(e)}` };
  }
}

// ---------- 四个操作 ----------

/**
 * 用户设目标：先写 json（进程空闲时 `handled` 记成现在的 `since`，免得桥把上一轮的结束当成要续跑），再挂进会话，最后寄设目标的信。
 * 已有的目标（模型设的，或进行中的用户目标）都换掉；步骤清单留着。寄信失败抛错，重设一次无害。
 */
export function setGoalByUser(o: OpOpts, text: string): Promise<Attached> {
  return guard(async () => {
    const bad = goalTextError(text);
    if (bad !== null) throw new GoalError("bad", bad);
    const now = o.now ?? Date.now();
    const st = await lookup(o.pipe, o.pid);
    await updateGoal(o.pid, (cur) => {
      const { end: _e, cleared: _c, ...rest } = cur ?? emptyGoal();
      return { ...rest, text, by: "user", at: now, status: "run", resumes: [], idleRuns: 0, ...(st.idle && st.since !== undefined ? { handled: st.since } : {}) };
    }, o.dir);
    const a = await attach(o);
    await send(o.pipe, o.pid, goalLetter(text));
    return a;
  });
}

/** 用户结束进行中的目标，种类是 `user`；理由可省。然后告诉父进程。 */
export function endGoalByUser(o: OpOpts, reason?: string): Promise<void> {
  return guard(async () => {
    if (reason !== undefined && chars(reason) > REASON_CHARS) throw new GoalError("bad", `理由有 ${chars(reason)} 个字，最多 ${REASON_CHARS} 个。缩短它。`);
    const why = reason === undefined || reason.trim() === "" ? "你结束了目标。" : reason;
    const now = o.now ?? Date.now();
    await lookup(o.pipe, o.pid);
    await updateGoal(o.pid, (cur) => {
      if (cur === null || cur.text === undefined) throw new GoalError("state", `进程 ${o.pid} 没有目标，不用结束。`);
      if (cur.status !== "run") throw new GoalError("state", `进程 ${o.pid} 的目标已经结束（${cur.end === undefined ? "?" : KIND_ZH[cur.end.kind]}），不用再结束。`);
      return { ...cur, status: "ended", end: { kind: "user", reason: why, at: now } };
    }, o.dir);
    await reportEnd(o.pipe, o.pid, o.dir);
  });
}

/**
 * 已结束的目标接着跑：状态回到进行中，进程空闲时 `handled` 记成现在的 `since`，寄一封续跑信，拿到回执再把这次记进 `resumes`（先寄后记）。
 * 目标被收起过（md 不在会话里）的，顺便挂回去。返回这是第几次续跑。
 */
export function resumeGoal(o: OpOpts): Promise<Attached & { n: number }> {
  return guard(async () => {
    const now = o.now ?? Date.now();
    const st = await lookup(o.pipe, o.pid);
    let wasCleared = false;
    const saved = (await updateGoal(o.pid, (cur) => {
      if (cur === null || cur.text === undefined) throw new GoalError("state", `进程 ${o.pid} 没有目标，没有什么可接着跑的。`);
      if (cur.status !== "ended") throw new GoalError("state", `进程 ${o.pid} 的目标还在进行，不用接着跑。`);
      wasCleared = cur.cleared === true;
      const { end: _e, cleared: _c, ...rest } = cur;
      return { ...rest, status: "run", idleRuns: 0, ...(st.idle && st.since !== undefined ? { handled: st.since } : {}) };
    }, o.dir))!;
    const a: Attached = wasCleared ? await attach(o) : { pending: false };
    const n = saved.resumes.length + 1;
    const left = saved.steps.filter((s) => s.status !== "done").length;
    await send(o.pipe, o.pid, continueLetter(n, left, currentStep(saved)?.text));
    await updateGoal(o.pid, (cur) => (cur === null || cur.status !== "run" ? cur : { ...cur, resumes: [...cur.resumes, { at: now, idle: 0 }] }), o.dir);
    return { ...a, n };
  });
}

/** 收起：从会话的 `context` 里拿掉 md，json 和 md 留着。进行中的目标要先结束。返回拿掉以后是进了待换配置还是立即生效。 */
export function clearGoal(o: OpOpts): Promise<{ pending: boolean }> {
  return guard(async () => {
    await lookup(o.pipe, o.pid);
    await updateGoal(o.pid, (cur) => {
      if (cur === null) throw new GoalError("state", `进程 ${o.pid} 没有目标，不用收起。`);
      if (cur.text !== undefined && cur.status === "run") throw new GoalError("state", `进程 ${o.pid} 的目标还在进行，先结束它再收起。`);
      return { ...cur, cleared: true };
    }, o.dir);
    const r = await detachGoal(o.pipe, o.pid, goalMdPath(o.pid, o.dir ?? goalDir()));
    return { pending: r.changed && r.pending };
  });
}
