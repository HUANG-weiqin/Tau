// todo、goal_set、goal_end（D123，kb-extras 的“目标”）：步骤清单和目标的三个工具。
// 读写都经 goal_store.ts；这里只管参数、规则和结果文字。结果文字固定：同样的情况一字不差，不放时间戳。
import { Fail, note, refuseUnknown, takeArgs } from "./common.ts";
import { attachGoal, goalMdPath, KIND_ZH, updateGoal } from "./goal_store.ts";
import type { EndKind, Goal, Step, StepStatus } from "./goal_store.ts";

export interface GoalOpts {
  proc: string;
  pipe: string;
  /** 毫秒数，测试用；不给就取现在。 */
  now?: number;
}

const STEPS_MAX = 20;
const STEP_CHARS = 80;
const GOAL_CHARS = 600;
const REASON_CHARS = 2000;

const SAMPLE_STEPS = `todo {"steps": [{"text": "读代码", "status": "done"}, {"text": "改代码", "status": "now"}, {"text": "跑测试", "status": "todo"}]}`;
const SAMPLE_END = `goal_end {"result": "blocked", "reason": "<要用户定什么>"}`;

const chars = (s: string): number => Array.from(s).length;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// ---------- 参数 ----------

/** 别家的 status 词：大小写、空格、连字符、下划线都不分。 */
const STATUS_WORDS: Record<string, StepStatus> = {
  todo: "todo",
  now: "now",
  done: "done",
  pending: "todo",
  inprogress: "now",
  completed: "done",
};

function parseStatus(raw: unknown, n: number): StepStatus {
  if (typeof raw === "string") {
    const hit = STATUS_WORDS[raw.toLowerCase().replace(/[\s_-]/g, "")];
    if (hit !== undefined) {
      if (raw !== hit) note(`status ${raw} 当作 ${hit}`);
      return hit;
    }
  }
  throw new Fail(`todo 的第 ${n} 步 status 不对：只能是 todo（还没做）、now（正在做）、done（做完了）。照这样调：${SAMPLE_STEPS}`);
}

/** 整份清单：每步 text（1 到 80 字）和 status；最多 20 步，now 最多一步。 */
function parseSteps(raw: unknown): { text: string; status: StepStatus }[] {
  let list = raw;
  if (typeof list === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(list);
    } catch {
      parsed = undefined;
    }
    if (!Array.isArray(parsed)) throw new Fail(`todo 的 steps 要是数组，不是字符串。照这样调：${SAMPLE_STEPS}`);
    note("steps 是字符串，按 JSON 数组解析了");
    list = parsed;
  }
  if (!Array.isArray(list)) throw new Fail(`todo 的 steps 要是数组。照这样调：${SAMPLE_STEPS}`);
  if (list.length > STEPS_MAX) throw new Fail(`todo 最多 ${STEPS_MAX} 步，你给了 ${list.length} 步。把相近的步骤合并，再调。`);
  const out: { text: string; status: StepStatus }[] = [];
  let plain = false;
  let noStatus = false;
  const extra = new Set<string>();
  list.forEach((item, i) => {
    const n = i + 1;
    let text: unknown;
    let status: StepStatus;
    if (typeof item === "string") {
      plain = true;
      text = item;
      status = "todo";
    } else if (isObj(item)) {
      for (const k of Object.keys(item)) if (k !== "text" && k !== "status") extra.add(k);
      text = item.text;
      if (item.status === undefined) {
        noStatus = true;
        status = "todo";
      } else status = parseStatus(item.status, n);
    } else {
      throw new Fail(`todo 的第 ${n} 步要写成 {"text": …, "status": …}。照这样调：${SAMPLE_STEPS}`);
    }
    if (typeof text !== "string" || text.trim() === "") throw new Fail(`todo 的第 ${n} 步 text 是空的：写这一步要做什么，1 到 ${STEP_CHARS} 个字。`);
    const t = text.trim();
    if (chars(t) > STEP_CHARS) throw new Fail(`todo 的第 ${n} 步 text 有 ${chars(t)} 个字，最多 ${STEP_CHARS} 个。缩短它，细节写进别处。`);
    out.push({ text: t, status });
  });
  if (plain) note("字符串的步骤当作 status 为 todo 的步骤");
  if (noStatus) note("没写 status 的步骤当作 todo");
  if (extra.size > 0) note(`步骤里的 ${[...extra].join("、")} 忽略了`);
  const now = out.map((s, i) => (s.status === "now" ? i + 1 : 0)).filter((i) => i > 0);
  if (now.length > 1) throw new Fail(`todo 同时只能有一步 now，你给了 ${now.length} 步（第 ${now.join("、")} 步）。只留正在做的那一步是 now，其余改成 todo 或 done，再调。`);
  return out;
}

function parseText(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "") throw new Fail(`goal_set 的 text 是空的：写做到什么程度算完，1 到 ${GOAL_CHARS} 个字。`);
  if (chars(raw) > GOAL_CHARS) throw new Fail(`goal_set 的 text 有 ${chars(raw)} 个字，最多 ${GOAL_CHARS} 个。缩短它。`);
  return raw;
}

function parseEnd(args: Record<string, unknown>): { result: "done" | "blocked"; reason: string } {
  const result = args.result;
  if (result !== "done" && result !== "blocked") throw new Fail(`goal_end 的 result 只能是 done（全做完了）或 blocked（有只能由用户定的事）。照这样调：${SAMPLE_END}`);
  const reason = args.reason;
  if (typeof reason !== "string" || reason.trim() === "") throw new Fail(`goal_end 的 reason 是空的：${result === "done" ? "写做了什么、怎么验证的" : "写清楚要用户定什么"}，1 到 ${REASON_CHARS} 个字。`);
  if (chars(reason) > REASON_CHARS) throw new Fail(`goal_end 的 reason 有 ${chars(reason)} 个字，最多 ${REASON_CHARS} 个。缩短它。`);
  return { result, reason };
}

// ---------- 结果文字 ----------

const MARK: Record<StepStatus, string> = { done: "x", now: ">", todo: " " };

const stepLine = (s: Step, i: number): string => `${i + 1}. [${MARK[s.status]}] ${s.text}`;

/** 目标的状态一行。 */
function stateLine(g: Goal | null): string {
  if (g === null || g.text === undefined) return "目标：没有目标。";
  if (g.status === "ended" && g.end !== undefined) return `目标：已结束（${KIND_ZH[g.end.kind]}）。`;
  return "目标：进行中。";
}

/** 把 md 挂进会话。挂不上不算工具失败：文件已经写好了，重试没用，把原因写进结果。 */
async function attach(opts: GoalOpts): Promise<{ pending: boolean; warn?: string }> {
  try {
    const r = await attachGoal(opts.pipe, opts.proc, goalMdPath(opts.proc));
    return { pending: r.changed && r.pending };
  } catch (e) {
    return { pending: false, warn: `没挂进会话：${e instanceof Error ? e.message : String(e)}` };
  }
}

// ---------- 三个工具 ----------

export async function todo(rawArgs: Record<string, unknown>, opts: GoalOpts): Promise<string> {
  const { args, unknown } = takeArgs("todo", rawArgs);
  refuseUnknown("todo", unknown);
  const steps = parseSteps(args.steps);
  const now = opts.now ?? Date.now();
  const saved = (await updateGoal(opts.proc, (cur) => {
    const base: Goal = cur ?? { steps: [], resumes: [], idleRuns: 0 };
    const prev = new Map(base.steps.map((s) => [s.text, s]));
    const merged: Step[] = steps.map((s) => {
      const at = prev.get(s.text)?.at ?? (s.status === "done" ? now : undefined);
      return { text: s.text, status: s.status, ...(at === undefined ? {} : { at }) };
    });
    return { ...base, steps: merged };
  }))!;
  // 每次写出非空清单都挂：已在第一个时 attachGoal 什么都不发；上次没挂上，这次补上。
  const a = saved.steps.length > 0 ? await attach(opts) : { pending: false };
  const lines = saved.steps.length === 0 ? ["清单已清空。"] : [`清单已更新，共 ${saved.steps.length} 步：`, ...saved.steps.map(stepLine)];
  lines.push(stateLine(saved));
  if (a.warn !== undefined) lines.push(a.warn);
  return lines.join("\n");
}

export async function goalSet(rawArgs: Record<string, unknown>, opts: GoalOpts): Promise<string> {
  const { args, unknown } = takeArgs("goal_set", rawArgs);
  refuseUnknown("goal_set", unknown);
  const text = parseText(args.text);
  const now = opts.now ?? Date.now();
  await updateGoal(opts.proc, (cur) => {
    if (cur?.by === "user" && cur.status === "run") {
      throw new Fail(`改不了用户设的目标：它还在进行。做不下去，或有只能由用户定的事，用 goal_end 带 blocked 写理由。照这样调：${SAMPLE_END}`);
    }
    const base: Goal = cur ?? { steps: [], resumes: [], idleRuns: 0 };
    const { end: _e, cleared: _c, ...rest } = base;
    return { ...rest, text, by: "model", at: now, status: "run", resumes: [], idleRuns: 0 };
  });
  const a = await attach(opts);
  const lines = [`目标已设：${text}`, "从现在起，你停下会被自动续跑，直到你用 goal_end 结束。", "做完了，或有只能由用户定的事，用 goal_end 写理由结束。"];
  if (a.pending) lines.push("这一段里你靠这条结果记住目标；换段以后它在系统提示词里。");
  if (a.warn !== undefined) lines.push(a.warn);
  return lines.join("\n");
}

export async function goalEnd(rawArgs: Record<string, unknown>, opts: GoalOpts): Promise<string> {
  const { args, unknown } = takeArgs("goal_end", rawArgs);
  refuseUnknown("goal_end", unknown);
  const { result, reason } = parseEnd(args);
  const now = opts.now ?? Date.now();
  await updateGoal(opts.proc, (cur) => {
    if (cur === null || cur.text === undefined || cur.status !== "run") throw new Fail("没有进行中的目标，不用结束。需要目标时用 goal_set。");
    const open = cur.steps.map((s, i) => ({ s, i })).filter(({ s }) => s.status !== "done");
    if (result === "done" && open.length > 0) {
      throw new Fail(
        `清单里还有没做完的步骤：\n${open.map(({ s, i }) => stepLine(s, i)).join("\n")}\n先做完它们；或者用 todo 改清单（去掉不做的步骤，并在 reason 里写明为什么不做），再用 goal_end 结束。`,
      );
    }
    const kind: EndKind = result;
    return { ...cur, status: "ended", end: { kind, reason, at: now } };
  });
  const lines = [`目标已结束（${KIND_ZH[result]}）。不会再被续跑。`];
  if (result === "blocked") lines.push("用户回你的信时，目标会接着跑。");
  return lines.join("\n");
}
