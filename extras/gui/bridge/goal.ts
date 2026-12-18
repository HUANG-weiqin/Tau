// 目标的续跑循环（D123，kb-extras 的“目标”一节）：桥自己订阅 `watch`，一轮结束目标还没结束就替用户寄一行“继续”。
// 判定是纯函数（`judgeRound`）；循环只做订阅、读 `history`、寄信和记账。不导入 src/。
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ConnectError, talk } from "../../tools/client.ts";
import { continueLetter, detachForeign, goalDir, readGoal, reportEnd, RESUME_PREFIX, updateGoal } from "../../tools/goal_store.ts";
import type { EndKind, Goal } from "../../tools/goal_store.ts";

/** 孤儿的 json 超过这么久没改才删：桥的管道和 home 对不上时，不会把真的目标文件全删了。 */
export const ORPHAN_MIN_AGE_MS = 7 * 24 * 3600 * 1000;

/** 内核在服务重启时给被打断的一轮写的结束原因（`src/kernel/decide.ts` 的固定文字，抄一份，测试对着源码查）。这样结束的一轮当正常结束判：升级 tau 要重启服务，不该结束所有在跑的目标。 */
export const RESTART_MODEL = "服务重启，模型调用被中断";
export const RESTART_TOOL = "服务重启，工具被中断";

/** 连续这么多轮没有动作，目标以卡住结束。 */
export const IDLE_RUNS_MAX = 3;

// ---------- 纯函数：判定 ----------

/** 一轮结束的投影：只取判定用的几项。`ended` 是 idle 的结束原因，和投影一样：`"done"`、`"stepLimit"`、`"stopped"` 或 `{ error }`。 */
export interface RoundInput {
  goal: Goal | null;
  ended: unknown;
  /** 进程自己的任务个数（`self.jobs`）。 */
  jobs: number;
  /** 在跑的（不处于 idle 的）子进程个数。 */
  children: number;
  /** 这一轮有没有工具调用。还没读 `history` 时不给。 */
  acted?: boolean;
  now: number;
}

export type Verdict =
  | { do: "none" }
  /** 要读 `history` 才能判：问清 `acted` 再来。 */
  | { do: "needTurn" }
  | { do: "resume"; letter: string; idleRuns: number }
  | { do: "end"; kind: EndKind; reason: string; idleRuns: number };

/** 当前步：`now` 那一步，没有就是第一个 `todo`。 */
function currentStep(g: Goal): { k: number; text: string } | null {
  let i = g.steps.findIndex((s) => s.status === "now");
  if (i < 0) i = g.steps.findIndex((s) => s.status === "todo");
  return i < 0 ? null : { k: i + 1, text: g.steps[i]!.text };
}

/** 按 kb-extras 的顺序判一轮：出错（服务重启那两句除外），被停止，任务和子进程，正常结束（步数用完也算）。 */
export function judgeRound(i: RoundInput): Verdict {
  const g = i.goal;
  if (g === null || g.status !== "run") return { do: "none" };
  const e = i.ended;
  if (typeof e === "object" && e !== null && "error" in e) {
    const reason = String((e as { error: unknown }).error);
    if (reason !== RESTART_MODEL && reason !== RESTART_TOOL) return { do: "end", kind: "error", reason, idleRuns: g.idleRuns };
  }
  if (e === "stopped") return { do: "end", kind: "stopped", reason: "你停下了这一轮。", idleRuns: g.idleRuns };
  if (i.jobs > 0 || i.children > 0) return { do: "none" };
  if (i.acted === undefined) return { do: "needTurn" };
  const idleRuns = i.acted ? 0 : g.idleRuns + 1;
  const cur = currentStep(g);
  if (idleRuns >= IDLE_RUNS_MAX) {
    const where = cur === null ? "" : `停在第 ${cur.k} 步：${cur.text}`;
    return { do: "end", kind: "stuck", reason: `连续 ${IDLE_RUNS_MAX} 次续跑都没有动作。${where}`, idleRuns };
  }
  const left = g.steps.filter((s) => s.status !== "done").length;
  return { do: "resume", letter: continueLetter(g.resumes.length + 1, left, cur?.text), idleRuns };
}

// ---------- 纯函数：读 history ----------

/** 一条消息（`history` 的 `message` 行里的）：只写用到的键。 */
export interface Msg {
  role: string;
  content?: unknown;
  timestamp?: number;
  tau?: { jobs?: unknown; handoff?: unknown; near?: unknown; after?: unknown; letters?: unknown };
}

const hasCall = (m: Msg): boolean => m.role === "assistant" && Array.isArray(m.content) && m.content.some((b) => (b as { type?: string })?.type === "toolCall");

/**
 * 这一轮的开头（kb-extras“这一轮从哪条消息开始”）：从段尾往回，第一条满足任一条的用户消息：是段里第一条；前一条是不带工具调用的助手消息（上一轮正常结束）；
 * 带 `tau.after`（上一轮没有正常结束，内核在下一封信前加了说明）。它和紧跟着它的几条用户消息（通知和信在同一处写进段）是开头，返回它们的位置；找不到返回空。
 * 安全点并进来的信、通知、`tau.near` 提醒前面是工具结果或别的用户消息，不是开头。
 */
export function turnHead(msgs: readonly Msg[]): number[] {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.role !== "user") continue;
    const prev = msgs[i - 1];
    if (i === 0 || (prev!.role === "assistant" && !hasCall(prev!)) || m.tau?.after !== undefined) {
      const out = [i];
      for (let j = i + 1; j < msgs.length && msgs[j]!.role === "user"; j++) out.push(j);
      return out;
    }
  }
  return [];
}

/** 这一轮（从开头往后）的助手消息里有没有工具调用。 */
export function turnActed(msgs: readonly Msg[]): boolean {
  const head = turnHead(msgs);
  const from = head[0];
  if (from === undefined) return false;
  return msgs.slice(from).some(hasCall);
}

const textOf = (m: Msg): string => (typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((b) => ((b as { type?: string; text?: string }).type === "text" ? (b as { text?: string }).text ?? "" : "")).join("") : "");

/**
 * 这条用户消息里有没有一封算数的信：发信的是用户，或是 `parent`（父进程回信也算）；不是续跑信；信自己不带 `handoff: true`（用户点“换段”寄的换段信，不是回话）。
 * 任务通知、`tau.near` 提醒的 `letters` 是空的，所以不算；子进程和别的进程的信不算。新段第一条（`tau.handoff`）也一样逐封判：用户的回信正好赶上换段时，进的就是它。
 * 一条消息合并了几封信（或前面有交接说明、原话块）时，按每封的 `at` 切正文，不用整段正文判前缀。没有 `tau.letters`（旧消息）当作用户的一封信。
 */
export function isRealLetter(m: Msg, parent?: string): boolean {
  if (m.role !== "user") return false;
  const text = textOf(m);
  if (m.tau?.letters === undefined) return m.tau?.jobs === undefined && m.tau?.handoff === undefined && m.tau?.near === undefined && !text.startsWith(RESUME_PREFIX);
  if (!Array.isArray(m.tau.letters)) return false;
  return (m.tau.letters as { from?: { kind?: string; id?: string }; handoff?: unknown; at?: [number, number] }[]).some((l) => {
    const from = l.from;
    const mine = from?.kind === "user" || (from?.kind === "process" && parent !== undefined && from.id === parent);
    return mine && l.handoff !== true && !(l.at === undefined ? text : text.slice(l.at[0], l.at[1])).startsWith(RESUME_PREFIX);
  });
}

// ---------- 循环 ----------

export interface GoalLoopOptions {
  pipe: string;
  /** 目标目录。桥传 `<home>/extras/goal`；默认 `goalDir()`。 */
  dir?: string;
  now?: () => number;
  /** 断线后重连的间隔：从 `retryMinMs` 起翻倍，到 `retryMaxMs` 为止。默认 2 秒到 30 秒。 */
  retryMinMs?: number;
  retryMaxMs?: number;
  /** 没拿到循环锁时，隔多久再试着接手。默认 30 秒。 */
  lockRetryMs?: number;
  /** 测试钩子：续跑信已有回执、还没记 `handled` 时调。抛错就中止这次处理。 */
  beforeRecord?: (pid: string) => void | Promise<void>;
  /** 出错的记录。默认 `console.error`。连不上服务不记。 */
  log?: (message: string) => void;
}

export interface GoalLoop {
  stop(): Promise<void>;
}

interface Seen {
  tag: string;
  ended: unknown;
  since: number | undefined;
  parent: string | undefined;
  jobs: number;
  /** 从 idle 变成过别的阶段：目标以 `blocked` 结束时要看是不是一封信叫醒的。 */
  woke: boolean;
  /** 运行中第一次见到：要查一次上下文里有没有别人的目标文件。 */
  fresh: boolean;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function startGoalLoop(opts: GoalLoopOptions): GoalLoop {
  const { pipe } = opts;
  const dir = opts.dir ?? goalDir();
  const now = opts.now ?? Date.now;
  const retryMin = opts.retryMinMs ?? 2000;
  const retryMax = opts.retryMaxMs ?? 30_000;
  const log = opts.log ?? ((m: string) => console.error(`[goal] ${m}`));
  const ctl = new AbortController();
  const signal = ctl.signal;
  const procs = new Map<string, Seen>();
  const workers = new Map<string, { running: boolean; dirty: boolean }>();
  const active = new Set<Promise<void>>();
  /** 这一次连上时 `ps` 里就有的进程：不算“运行中第一次见到”。 */
  let known = new Set<string>();
  const stopped = (): boolean => signal.aborted;

  async function history(pid: string): Promise<Msg[]> {
    const out: Msg[] = [];
    let error: string | undefined;
    const ok = await talk(pipe, { op: "history", process: pid }, (r) => {
      if (r.type === "message") out.push(r.message as Msg);
      else if (r.type === "error") error = String(r.message);
      return r.type === "end" || r.type === "error";
    }, signal);
    if (error !== undefined) throw new Error(error);
    if (!ok) throw new Error("读历史被中断");
    return out;
  }

  /** 寄一封用户的信，拿到回执才返回。 */
  async function send(pid: string, text: string): Promise<void> {
    let error: string | undefined;
    let got = false;
    await talk(pipe, { op: "send", process: pid, text }, (r) => {
      if (r.type === "error") error = String(r.message);
      if (r.type === "receipt") got = true;
      return r.type === "receipt" || r.type === "error";
    }, signal);
    if (error !== undefined) throw new Error(error);
    if (!got) throw new Error("没有拿到回执");
  }

  const childrenRunning = (pid: string): number => [...procs.values()].filter((p) => p.parent === pid && p.tag !== "idle").length;

  /** 以 `blocked` 结束以后，新一轮是一封信开的：目标接着跑。 */
  async function checkResume(pid: string): Promise<void> {
    const g = readGoal(pid, dir);
    if (g === null || g.status !== "ended" || g.end?.kind !== "blocked") return;
    const msgs = await history(pid);
    const parent = procs.get(pid)?.parent;
    const at = g.end.at;
    if (!turnHead(msgs).some((i) => isRealLetter(msgs[i]!, parent) && (msgs[i]!.timestamp ?? 0) > at)) return;
    if (stopped()) return;
    await updateGoal(pid, (cur) => {
      if (cur === null || cur.status !== "ended" || cur.end?.kind !== "blocked" || cur.end.at !== at) return cur;
      const { end: _, ...rest } = cur;
      return { ...rest, status: "run", idleRuns: 0 };
    }, dir);
  }

  async function round(pid: string, st: Seen): Promise<void> {
    if (st.tag !== "idle") return;
    const g = readGoal(pid, dir);
    if (g === null) return;
    if (g.status === "ended") {
      await reportEnd(pipe, pid, dir);
      return;
    }
    if (g.status !== "run" || st.ended === undefined || st.since === undefined || g.handled === st.since) return;
    const since = st.since;
    const base = { goal: g, ended: st.ended, jobs: st.jobs, children: childrenRunning(pid), now: now() };
    let v = judgeRound(base);
    if (v.do === "needTurn") {
      const acted = turnActed(await history(pid));
      // 读历史的时候子进程的状态可能变了：再数一次。
      v = judgeRound({ ...base, acted, children: childrenRunning(pid), now: now() });
    }
    if (stopped() || v.do === "none" || v.do === "needTurn") return;
    if (v.do === "end") {
      const { kind, reason, idleRuns } = v;
      const at = now();
      await updateGoal(pid, (cur) => (cur === null || cur.status !== "run" || cur.handled === since ? cur : { ...cur, status: "ended", end: { kind, reason, at }, idleRuns, handled: since }), dir);
      await reportEnd(pipe, pid, dir);
      return;
    }
    // 先寄后记：崩溃在两步之间，重启后会再寄一封，运行中的信排到安全点并进去，无害。
    await send(pid, v.letter);
    await opts.beforeRecord?.(pid);
    if (stopped()) return;
    const { idleRuns } = v;
    const at = now();
    await updateGoal(pid, (cur) => (cur === null || cur.status !== "run" || cur.handled === since ? cur : { ...cur, handled: since, idleRuns, resumes: [...cur.resumes, { at, idle: idleRuns }] }), dir);
  }

  async function handle(pid: string): Promise<void> {
    if (procs.get(pid) === undefined || stopped()) return;
    // 标记在做之前取走，失败了放回去：下次更新再试，不丢。
    if (procs.get(pid)!.fresh) {
      procs.get(pid)!.fresh = false;
      try {
        await detachForeign(pipe, pid, dir);
      } catch (e) {
        const c = procs.get(pid);
        if (c !== undefined) c.fresh = true;
        throw e;
      }
    }
    if (procs.get(pid)!.woke) {
      procs.get(pid)!.woke = false;
      try {
        await checkResume(pid);
      } catch (e) {
        const c = procs.get(pid);
        if (c !== undefined) c.woke = true;
        throw e;
      }
    }
    const st = procs.get(pid);
    if (st === undefined || stopped()) return;
    await round(pid, { ...st });
  }

  function kick(pid: string): void {
    if (stopped()) return;
    const w = workers.get(pid) ?? { running: false, dirty: false };
    workers.set(pid, w);
    if (w.running) {
      w.dirty = true;
      return;
    }
    w.running = true;
    const p = (async () => {
      try {
        do {
          w.dirty = false;
          try {
            await handle(pid);
          } catch (e) {
            if (!stopped()) log(`${pid}：${errText(e)}`);
          }
        } while (w.dirty && !stopped());
      } finally {
        w.running = false;
      }
    })();
    active.add(p);
    void p.finally(() => active.delete(p));
  }

  /** 记下一个进程的投影；返回它。`ps` 的快照和 `watch` 的更新共用。 */
  function record(self: any): Seen | null {
    const pid = self?.id;
    if (typeof pid !== "string") return null;
    const tag = String(self.phase?.tag);
    const prev = procs.get(pid);
    const next: Seen = {
      tag,
      ended: self.phase?.ended,
      since: typeof self.since === "number" ? self.since : undefined,
      parent: typeof self.parent === "string" ? self.parent : undefined,
      jobs: Array.isArray(self.jobs) ? self.jobs.length : 0,
      woke: (prev?.woke ?? false) || (prev !== undefined && prev.tag === "idle" && tag !== "idle"),
      fresh: prev === undefined ? !known.has(pid) : prev.fresh,
    };
    procs.set(pid, next);
    // 子进程变空闲：父进程那一轮结束时因为它还在跑没处理，现在重判（子进程不一定回信）。
    if (prev !== undefined && prev.tag !== "idle" && tag === "idle" && next.parent !== undefined) kick(next.parent);
    return next;
  }

  function onUpdate(self: any): void {
    if (record(self) !== null) kick(self.id);
  }

  /** 目标目录里有、进程表里没有的（被 `remove` 了），而且 json 超过 7 天没改：删它的 json 和 md。 */
  async function sweepOrphans(ids: Set<string>): Promise<void> {
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch {
      return;
    }
    for (const f of files) {
      const m = /^([A-Za-z0-9_-]{1,64})\.json$/.exec(f);
      if (m === null || ids.has(m[1]!)) continue;
      try {
        if (now() - statSync(join(dir, f)).mtimeMs < ORPHAN_MIN_AGE_MS) continue;
      } catch {
        continue;
      }
      await updateGoal(m[1]!, () => null, dir);
    }
  }

  async function connect(): Promise<void> {
    const rows: any[] = [];
    let listed = false;
    await talk(pipe, { op: "ps" }, (r) => {
      if (r.type === "ps" && Array.isArray(r.processes)) {
        listed = true;
        for (const p of r.processes) if (typeof p?.self?.id === "string") rows.push(p.self);
      }
      return r.type === "ps" || r.type === "error";
    }, signal);
    if (stopped()) return;
    if (listed) {
      const ids = new Set<string>(rows.map((r) => r.id as string));
      known = ids;
      // 先把全部进程填进表，再处理任何一个：父进程不能比子进程先判，把在跑的子进程数成 0。
      for (const id of [...procs.keys()]) if (!ids.has(id)) procs.delete(id);
      for (const r of rows) record(r);
      await sweepOrphans(ids);
    }
    await talk(pipe, { op: "watch" }, (r) => {
      if (r.type === "update") onUpdate(r.self);
      else if (r.type === "removed" && typeof r.process === "string") procs.delete(r.process);
      return r.type === "error";
    }, signal);
  }

  // ---- 只跑一个循环：<dir>/loop.lock 写着持有者的系统进程号 ----
  const lockFile = join(dir, "loop.lock");
  let held = false;
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  };
  function takeLoopLock(): boolean {
    mkdirSync(dir, { recursive: true });
    for (let n = 0; n < 3; n++) {
      try {
        writeFileSync(lockFile, String(process.pid), { flag: "wx" });
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      const pid = Number.parseInt(readFileSync(lockFile, "utf8").trim(), 10);
      if (Number.isInteger(pid) && pid > 0 && alive(pid)) return false;
      rmSync(lockFile, { force: true });
    }
    return false;
  }

  const lockRetry = opts.lockRetryMs ?? 30_000;
  const main = (async () => {
    // 没拿到锁：别的循环在跑，隔一阵再试，它退出了就接手。
    while (!stopped()) {
      try {
        held = takeLoopLock();
      } catch (e) {
        log(`拿不到循环锁：${errText(e)}`);
      }
      if (held) break;
      try {
        await sleep(lockRetry, undefined, { signal });
      } catch {
        return;
      }
    }
    if (stopped()) return;
    let wait = retryMin;
    let complained = false;
    while (!stopped()) {
      const t0 = Date.now();
      try {
        await connect();
        complained = false;
      } catch (e) {
        if (!(e instanceof ConnectError) && !stopped() && !complained) {
          complained = true;
          log(`订阅断了：${errText(e)}`);
        }
      }
      if (stopped()) return;
      // 连上过一阵子才断的，从头退避；连不上的，翻倍。
      if (Date.now() - t0 > retryMax) wait = retryMin;
      try {
        await sleep(wait, undefined, { signal });
      } catch {
        return;
      }
      wait = Math.min(retryMax, wait * 2);
    }
  })();

  return {
    async stop() {
      ctl.abort();
      await main;
      while (active.size > 0) await Promise.allSettled([...active]);
      if (held) rmSync(lockFile, { force: true });
    },
  };
}
