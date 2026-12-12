// 执行器：库外副作用的开始、中止、上报（见 .knowledge/kb-executor.md）。不做决策，不重试。
import { effectOf, hurried } from "../kernel/decide.ts";
import { textContent, unreachable } from "../kernel/types.ts";
import type { DatabaseSync } from "node:sqlite";
import type { AssistantMessage, DeclaredCall, Effect, Input, JobOutcome, JobReport, Message, Process, ProcessId, ToolCall, ToolResultContent } from "../kernel/types.ts";
import type { Image } from "../images.ts";
import { putBlobs } from "../store/blobs.ts";
import { loadProcess, loadSegment, putMail, tx } from "../store/db.ts";
import type { JobState } from "../tools/jobs.ts";

export interface Claimed {
  process: Process;
  segment: Message[];
  effect: Effect;
}

/**
 * 工具的结果。带图的 `content` 输出还带着要存的图片：内容里是 `blob:<hash>` 引用，字节由执行器在上报结果的事务里插入 `blobs`。
 * `calls` 是 `content` 输出声明的库内动作，`job` 是任务的事实（D117）：执行器原样放进结果的输入，不解释它们。
 */
export type ToolOutput = ToolResultContent & { images?: readonly Image[]; calls?: readonly DeclaredCall[]; job?: JobReport };

/** 真正的动作。抛出或拒绝时，执行器把它上报为失败的结果。 */
export interface Actions {
  callModel(job: Claimed, signal: AbortSignal): Promise<AssistantMessage>;
  /** `hurry` 被中止就是“有信在排队”（D104）：只有内置 bash 理它，别的工具忽略。 */
  runTool(job: Claimed, call: ToolCall, signal: AbortSignal, hurry: AbortSignal): Promise<ToolOutput>;
}

/** 任务在磁盘上的事实（D117）。和 `Actions` 一样可以换成假的。 */
export interface JobHost {
  /** 判定：在跑、已退出、没留下退出码。不抛错。 */
  probe(p: Process, n: number): JobState;
  /** 结束任务。可以重复调。 */
  kill(p: Process, n: number): Promise<void>;
  /** 汇报用：输出文件的路径和最后几行。 */
  output(p: Process, n: number): { log: string; tail: string };
  /** 7 天清理。 */
  sweep(): void;
}

export interface Executor {
  /** 取一个 `pending` 的副作用并开始它；没有就返回 null。返回的 promise 在结果写回或被丢弃之后完成。 */
  startNext(): Promise<void> | null;
  /** 中止一个正在运行的副作用；它不在运行时什么都不做。 */
  abort(id: ProcessId, n: number): void;
  /** 催一个正在运行的副作用（D104）；它不在运行时什么都不做。 */
  hurry(id: ProcessId, n: number): void;
  /** 这个进程在执行器里还有没收尾的动作（包括已被中止、还没结束的）。只读。服务删进程之前用它。 */
  busy(id: ProcessId): boolean;
  /** 让看着的任务和这个进程记录的 `jobs` 一致：记录里有、还没看的开始看，标着 `stopping` 的结束它；记录里没有的不再看，不结束它。 */
  watch(p: Process): void;
  /** 对每个看着的、还没汇报的任务判定一次，结束了的在一个事务里汇报，有汇报就调 `wake`。定时器每 `tickMs` 调一次；测试直接调。 */
  tick(): void;
  /** 启动对账做完以后调：先判定一轮，再做 7 天清理，之后每天清一次。清理不能早于第一轮判定：还没汇报的任务的文件不能先被清掉。 */
  ready(): void;
  /** 停掉定时器。服务关库之前调。 */
  stop(): void;
}

/** 看着的一个任务（活状态）。`p` 是最近一次 `watch` 收到的记录。 */
interface Watched {
  p: Process;
  n: number;
  /** 上次让它结束的时刻；没试过是 undefined。 */
  killedAt: number | undefined;
  /** 上一次 `kill` 还没返回：不并发调第二次。 */
  killing: boolean;
  /** 已经汇报过：留在表里，直到记录里没有它，免得重复判定。 */
  reported: boolean;
}

/** 文件多了以后清一遍要读几万个文件，不能太勤。 */
const SWEEP_EVERY_MS = 24 * 3600 * 1000;
/** 标着 `stopping` 的任务还在跑时，隔这么久再结束一次（`killJob` 有时什么都没杀就返回）。 */
export const KILL_RETRY_MS = 10_000;

/**
 * 启动执行器。先做启动恢复，所以每次服务启动只能建一个。
 * `host` 不给就不看任务（`watch`、`tick`、`ready` 什么都不做）。`wake`：信箱里有新东西了。
 */
export function createExecutor(db: DatabaseSync, actions: Actions, host?: JobHost, wake: () => void = () => {}, tickMs = 1000, killRetryMs = KILL_RETRY_MS): Executor {
  recover(db);
  /** 执行器唯一的活状态：正在运行的副作用的中止开关和催的开关。 */
  const running = new Map<string, { abort: AbortController; hurry: AbortController }>();
  const key = (id: ProcessId, n: number) => JSON.stringify([id, n]);
  /** 看着的任务。表不空时有一个定时器，空了就停。 */
  const watched = new Map<string, Watched>();
  let ticker: NodeJS.Timeout | undefined;
  let sweeper: NodeJS.Timeout | undefined;
  /** `stop()` 以后不再起定时器，也不再碰库（库随后会关）。 */
  let stopped = false;
  const sync = (): void => {
    if (stopped) return;
    if (watched.size > 0 && !ticker) ticker = setInterval(tick, tickMs).unref();
    else if (watched.size === 0 && ticker) {
      clearInterval(ticker);
      ticker = undefined;
    }
  };
  /** 结束一个任务，不等它，出错不管；上一次还没返回就不再调。 */
  const kill = (w: Watched): void => {
    if (!host || w.killing) return;
    w.killing = true;
    w.killedAt = Date.now();
    attempt(() => host.kill(w.p, w.n))
      .catch(() => {})
      .finally(() => (w.killing = false));
  };
  function tick(): void {
    if (!host || stopped) return;
    let woke = false;
    for (const [k, w] of [...watched]) {
      if (w.reported) continue;
      const state = host.probe(w.p, w.n);
      if (state.state === "running") {
        if (w.p.jobs?.some((j) => j.n === w.n && j.stopping) && w.killedAt !== undefined && Date.now() - w.killedAt >= killRetryMs) kill(w);
        continue;
      }
      if (report(db, host, w, state)) {
        w.reported = true;
        woke = true;
      } else watched.delete(k); // 进程没了，或任务已不在记录里（结果先到了）
    }
    sync();
    if (woke) wake();
  }
  return {
    startNext() {
      const job = claim(db);
      if (!job) return null;
      const k = key(job.process.id, job.effect.n);
      const live = { abort: new AbortController(), hurry: new AbortController() };
      if (hurried(job.process)) live.hurry.abort();
      running.set(k, live);
      return act(actions, job, live.abort.signal, live.hurry.signal)
        .then((outcome) => complete(db, job, outcome))
        .finally(() => running.delete(k));
    },
    abort(id, n) {
      running.get(key(id, n))?.abort.abort();
    },
    hurry(id, n) {
      running.get(key(id, n))?.hurry.abort();
    },
    busy(id) {
      const prefix = `${JSON.stringify([id]).slice(0, -1)},`;
      return [...running.keys()].some((k) => k.startsWith(prefix));
    },
    watch(p) {
      if (!host || stopped) return;
      const jobs = p.jobs ?? [];
      for (const j of jobs) {
        const k = key(p.id, j.n);
        const w = watched.get(k) ?? { p, n: j.n, killedAt: undefined, killing: false, reported: false };
        watched.set(k, w);
        w.p = p;
        if (j.stopping && w.killedAt === undefined) kill(w);
      }
      for (const [k, w] of watched) if (w.p.id === p.id && !jobs.some((j) => j.n === w.n)) watched.delete(k);
      sync();
    },
    tick,
    ready() {
      if (!host || stopped) return;
      tick();
      host.sweep();
      sweeper ??= setInterval(() => host.sweep(), SWEEP_EVERY_MS).unref();
    },
    stop() {
      stopped = true;
      if (ticker) clearInterval(ticker);
      if (sweeper) clearInterval(sweeper);
      ticker = sweeper = undefined;
    },
  };
}

/**
 * 汇报一个任务的结果，一个事务：重新读进程记录；进程没了或编号不在 `jobs` 里就不放（返回 false），否则把 `jobResult` 放进信箱。
 * 退出码有效是 `exited`；没留下退出码：记录里标着 `stopping` 是 `stopped`，否则是 `lost`。
 */
function report(db: DatabaseSync, host: JobHost, w: Watched, state: Exclude<JobState, { state: "running" }>): boolean {
  return tx(db, () => {
    const p = loadProcess(db, w.p.id);
    const job = p?.jobs?.find((j) => j.n === w.n);
    if (!p || !job) return false;
    const { log, tail } = host.output(p, w.n);
    const outcome: JobOutcome =
      state.state === "exited" ? { status: "exited", code: state.code, tail, ms: Math.max(0, state.at - job.startedAt) } : job.stopping ? { status: "stopped", tail, ms: Math.max(0, Date.now() - job.startedAt) } : { status: "lost" };
    putMail(db, p.id, { kind: "jobResult", job: w.n, log, outcome });
    return true;
  });
}

/** 启动恢复，一个事务：`running` 的行一律删除，作为 `interrupted` 结果放进信箱。`pending` 的行正常开始。 */
function recover(db: DatabaseSync): void {
  tx(db, () => {
    for (const row of db.prepare("DELETE FROM effects WHERE status = 'running' RETURNING process_id, n").all()) {
      const id = row.process_id as string;
      const n = row.n as number;
      const phase = loadProcess(db, id)?.phase ?? { tag: "idle" };
      switch (phase.tag) {
        case "awaitingModel":
          putMail(db, id, { kind: "modelResult", n, outcome: { status: "interrupted" } });
          break;
        case "awaitingTool":
          putMail(db, id, { kind: "toolResult", n, outcome: { status: "interrupted" } });
          break;
        case "idle":
          throw new Error(`待办副作用表里有进程 ${id} 的一行，但它不在等副作用。`);
        default:
          unreachable(phase);
      }
    }
  });
}

/** 一个事务：取一个 `pending` 行，读出进程记录和当前段，算出副作用，标记为 `running`。 */
function claim(db: DatabaseSync): Claimed | null {
  return tx(db, () => {
    const row = db.prepare("SELECT process_id, n FROM effects WHERE status = 'pending' LIMIT 1").get();
    if (!row) return null;
    const process = loadProcess(db, row.process_id as string);
    const segment = process ? loadSegment(db, process) : [];
    const effect = process ? effectOf(process, segment) : null;
    if (!process || !effect || effect.n !== row.n) throw new Error(`待办副作用表和进程 ${String(row.process_id)} 不一致。`);
    db.prepare("UPDATE effects SET status = 'running' WHERE process_id = ?").run(process.id);
    return { process, segment, effect };
  });
}

/** 动作的结果：要放进信箱的输入，加上它引用的图片（只有带图的工具结果有）。 */
interface Outcome {
  input: Input;
  images: readonly Image[];
}

/** 一个事务：这一行还在，就删掉它，把图片存进 `blobs`，把结果放进信箱；已经不在，就丢弃结果和图片。 */
function complete(db: DatabaseSync, job: Claimed, { input, images }: Outcome): void {
  tx(db, () => {
    const gone = db.prepare("DELETE FROM effects WHERE process_id = ? AND n = ?").run(job.process.id, job.effect.n);
    if (Number(gone.changes) === 0) return;
    putBlobs(db, images);
    putMail(db, job.process.id, input);
  });
}

/** 同步开始动作，返回它的结果。失败也是结果。 */
function act(actions: Actions, job: Claimed, signal: AbortSignal, hurry: AbortSignal): Promise<Outcome> {
  const e = job.effect;
  switch (e.kind) {
    case "callModel":
      return attempt(() => actions.callModel(job, signal)).then(
        (message): Outcome => ({ input: { kind: "modelResult", n: e.n, outcome: { status: "ok", message } }, images: [] }),
        (err: unknown): Outcome => ({ input: { kind: "modelResult", n: e.n, outcome: { status: "ok", message: failedReply(job.process, err) } }, images: [] }),
      );
    case "runTool":
      return attempt(() => actions.runTool(job, e.call, signal, hurry)).then(
        ({ images = [], calls, job: report, ...content }): Outcome => ({ input: { kind: "toolResult", n: e.n, outcome: { status: "ok", content, ...(calls ? { calls: [...calls] } : {}), ...(report ? { job: report } : {}) } }, images }),
        (err: unknown): Outcome => ({ input: { kind: "toolResult", n: e.n, outcome: { status: "ok", content: { content: textContent(`工具执行失败：${message(err)}`), isError: true } } }, images: [] }),
      );
    default:
      return unreachable(e);
  }
}

/** 同步调用 `f`；同步抛出也变成被拒绝的 promise。 */
function attempt<T>(f: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve) => resolve(f()));
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function failedReply(p: Process, err: unknown): AssistantMessage {
  const [provider = "", ...model] = p.preset.model.split("/");
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  return {
    role: "assistant",
    content: [],
    api: "unknown",
    provider,
    model: model.join("/"),
    usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
    stopReason: "error",
    errorMessage: message(err),
    timestamp: Date.now(),
  };
}
