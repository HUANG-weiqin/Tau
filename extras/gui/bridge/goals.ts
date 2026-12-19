// 目标的路由（D123，kb-gui 的 POST 接口）：读目标文件，设、结束、接着跑、收起走 tools/goal_ops.ts，和 `tx goal` 共用。
import { readdirSync } from "node:fs";
import { ConnectError } from "../../tools/client.ts";
import { clearGoal, currentStep, endGoalByUser, GoalError, resumeGoal, setGoalByUser } from "../../tools/goal_ops.ts";
import { readGoal } from "../../tools/goal_store.ts";
import type { EndKind, Goal } from "../../tools/goal_store.ts";
import { HttpError } from "./util.ts";

export interface GoalSummary {
  process: string;
  text?: string;
  by?: "user" | "model";
  at?: number;
  status?: "run" | "ended";
  end?: { kind: EndKind; reason: string; at: number };
  cleared: boolean;
  /** 做完几步、共几步。 */
  stepsDone: number;
  stepsTotal: number;
  /** 正在做的那一步的文字（`now`，没有就是第一个 `todo`）；没有是 null。 */
  step: string | null;
  /** 正在做的那一步的序号，从 1 起，和 `step` 一起算；没有是 null。 */
  stepN: number | null;
  /** 续跑几次。 */
  resumes: number;
  idleRuns: number;
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;

function checkProcess(v: unknown): string {
  if (typeof v !== "string" || !ID.test(v)) throw new HttpError(400, "process 必须是进程 ID");
  return v;
}

export function summarize(process: string, g: Goal): GoalSummary {
  const cur = currentStep(g);
  return {
    process,
    ...(g.text === undefined ? {} : { text: g.text }),
    ...(g.by === undefined ? {} : { by: g.by }),
    ...(g.at === undefined ? {} : { at: g.at }),
    ...(g.status === undefined ? {} : { status: g.status }),
    ...(g.end === undefined ? {} : { end: { kind: g.end.kind, reason: g.end.reason, at: g.end.at } }),
    cleared: g.cleared === true,
    stepsDone: g.steps.filter((s) => s.status === "done").length,
    stepsTotal: g.steps.length,
    step: cur?.text ?? null,
    stepN: cur?.k ?? null,
    resumes: g.resumes.length,
    idleRuns: g.idleRuns,
  };
}

/** 目录里每个有目标文件的进程一项，新设的在前。读不到（坏了、形状不对）的跳过。 */
export function listGoals(dir: string): { goals: GoalSummary[] } {
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return { goals: [] };
  }
  const goals: GoalSummary[] = [];
  for (const f of files) {
    const m = /^([A-Za-z0-9_-]{1,64})\.json$/.exec(f);
    if (m === null) continue;
    const g = readGoal(m[1]!, dir);
    if (g !== null) goals.push(summarize(m[1]!, g));
  }
  goals.sort((a, b) => (b.at ?? 0) - (a.at ?? 0) || a.process.localeCompare(b.process));
  return { goals };
}

export function getGoal(dir: string, body: Record<string, unknown>): { goal: Goal | null } {
  return { goal: readGoal(checkProcess(body.process), dir) };
}

/** 把操作的失败变成 HTTP 错误：参数不对 400，没有进程 404，状态不对 409，连不上服务 503。 */
async function mapped<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof GoalError) throw new HttpError(e.kind === "bad" ? 400 : e.kind === "nope" ? 404 : 409, e.message);
    if (e instanceof ConnectError) throw new HttpError(503, "连不上 tau 服务，先运行 tau serve");
    throw e;
  }
}

export type GoalAction = "set" | "end" | "resume" | "clear";

/** 设、结束、接着跑、收起。回 `{ ok: true, ... }`；`pending` 是进了待换配置，`warn` 是没挂进会话的原因，`n` 是第几次续跑。 */
export async function goalAction(action: GoalAction, pipe: string, dir: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const o = { pipe, pid: checkProcess(body.process), dir };
  if (action === "set") {
    if (typeof body.text !== "string") throw new HttpError(400, "text 必须是字符串");
    const a = await mapped(() => setGoalByUser(o, body.text as string));
    return { ok: true, pending: a.pending, ...(a.warn === undefined ? {} : { warn: a.warn }) };
  }
  if (action === "end") {
    if (body.reason !== undefined && typeof body.reason !== "string") throw new HttpError(400, "reason 必须是字符串");
    await mapped(() => endGoalByUser(o, body.reason as string | undefined));
    return { ok: true };
  }
  if (action === "resume") {
    const r = await mapped(() => resumeGoal(o));
    return { ok: true, n: r.n, pending: r.pending, ...(r.warn === undefined ? {} : { warn: r.warn }) };
  }
  const r = await mapped(() => clearGoal(o));
  return { ok: true, pending: r.pending };
}
