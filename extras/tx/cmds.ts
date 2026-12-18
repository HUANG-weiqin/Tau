// tx 的命令。每个命令返回退出码，出错抛 Exit。只用线协议和上层的小件，不导入 src/。
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { ConnectError } from "../tools/client.ts";
import { extrasDir } from "../tools/common.ts";
import { clearGoal, endGoalByUser, goalStateLine, GoalError, resumeGoal, setGoalByUser } from "../tools/goal_ops.ts";
import { KIND_ZH, readGoal } from "../tools/goal_store.ts";
import type { Goal } from "../tools/goal_store.ts";
import { listPresets } from "../tools/list_presets.ts";
import { describe } from "../tools/peek.ts";
import { presetsDir } from "../tools/presets.ts";
import { phaseText } from "../tools/wait.ts";
import { Exit, bodyOf, ids, intOpt, parse, usage, winPath } from "./args.ts";
import type { Parsed } from "./args.ts";
import { ask, idHint, receipt, withIdHint } from "./net.ts";

export interface Ctx {
  pipe: string;
  cwd: string;
}

const out = (s: string): void => void process.stdout.write(s);
const err = (s: string): void => void process.stderr.write(s);
const ID_RE = /^[0-9a-z][0-9a-z_-]{0,31}$/;
const DEFAULT_WAIT_SECONDS = 100;
const DEFAULT_LAST = 20;

/** 自己生成进程 ID：连接断了、结果未知时，调用方还有 ID 能查。 */
const genId = (): string => `t${randomBytes(5).toString("hex")}`;

function checkId(id: string): string {
  if (!ID_RE.test(id)) throw usage(`进程 ID 只许小写字母、数字、下划线和连字符，以字母或数字开头，最多 32 个字符，收到“${id}”。`);
  return id;
}

function oneId(rest: string[], what: string): string {
  const all = ids(rest);
  if (all.length !== 1) throw usage(`${what}要正好一个进程 ID。`);
  return all[0]!;
}

function images(paths: string[] | undefined, cwd: string): string[] | undefined {
  if (paths === undefined) return undefined;
  return paths.map((raw) => {
    const p = winPath(raw, cwd);
    try {
      return readFileSync(p).toString("base64");
    } catch (e) {
      throw usage(`读不出图片 ${p}：${e instanceof Error ? e.message : String(e)}`);
    }
  });
}

/**
 * `--memory NS` 和 `--no-memory`：undefined 是不写（按预设的默认记忆库），null 是卸下记忆。
 * 两个一起给是用法错误；`--memory` 后面是空串也拒绝，让它改用 `--no-memory`。
 */
function memoryOpt(p: Parsed): string | null | undefined {
  const raw = p.values.get("memory");
  const none = p.flags.has("no-memory");
  if (raw !== undefined && none) throw usage("--memory 和 --no-memory 只能给一个：要挂记忆库写 --memory <记忆库名>，要不挂记忆用 --no-memory。");
  if (raw === undefined) return none ? null : undefined;
  const ns = raw.trim();
  if (ns === "") throw usage("--memory 后面是空的：要挂记忆库就写记忆库名（tx ps 里“记忆”那一栏），要不挂记忆用 --no-memory。");
  if (ns !== raw) err(`注：记忆库名 ${JSON.stringify(raw)} 当作 ${ns}\n`);
  return ns;
}

/** 预设拼错了，列出现有的。 */
async function presetHint(preset: string): Promise<string> {
  if (existsSync(path.join(presetsDir(), `${preset}.md`))) return "";
  const ids = (await listPresets(presetsDir()).catch(() => [])).map((r) => r.id);
  return ids.length > 0 ? `\n没有预设 ${preset}。现有的预设：${ids.join("、")}。` : `\n没有预设 ${preset}，~/.tau/presets 里也没有预设文件。`;
}

// ---------- 文字格式 ----------

export function endedLabel(e: unknown): string {
  if (e === "done") return "正常结束";
  if (e === "stepLimit") return "步数用完";
  if (e === "stopped") return "被停止";
  if (typeof e === "object" && e !== null && "error" in e) return `出错：${String((e as { error: unknown }).error)}`;
  return "结束了";
}

/** 最终回复：从末尾往前找，先遇到用户消息是空串，先遇到助手消息把它的 text 块直接连起来，工具结果跳过（kb-kernel 的“最终回复”）。 */
export function finalOf(messages: any[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === "user") {
      if (m.tau?.near === true) continue; // 内核的提醒不是信，当它不存在（同内核 finalReply）
      return "";
    }
    if (m?.role === "assistant") return (Array.isArray(m.content) ? m.content : []).filter((b: any) => b?.type === "text").map((b: any) => String(b.text ?? "")).join("");
  }
  return "";
}

const k = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

function ago(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}秒`;
  if (s < 3600) return `${Math.floor(s / 60)}分`;
  if (s < 86400) return `${(Math.floor(s / 360) / 10).toFixed(1)}时`;
  return `${(Math.floor(s / 8640) / 10).toFixed(1)}天`;
}

/** 一个进程一行：比 `tau ps` 多父进程、模型、排队数、任务数、在跑的子进程数；挂了记忆库的多一栏“记忆”。`kids` 是在跑的子进程数（投影的 `children` 的个数）。 */
export function psLine(p: any, kids = 0): string {
  const ph = p.phase;
  const phase = ph.tag === "idle" ? `idle${ph.ended === undefined ? "" : `(${typeof ph.ended === "string" ? ph.ended : "error"})`}` : ph.tag === "awaitingModel" ? `${ph.purpose === "handoff" ? "换段中" : "等模型"} 第${ph.steps}步` : `等工具 第${ph.steps}步`;
  return [
    p.id, p.preset, ...(p.memory === undefined ? [] : [`记忆 ${p.memory}`]), phase, `${k(p.context.used)}/${k(p.context.window)}`, `段${p.segment}`, ago(p.age),
    `父 ${p.parent ?? "-"}`, `模型 ${p.model}`, `排队 ${ph.tag === "idle" ? 0 : ph.queued}`, `任务 ${p.jobs?.length ?? 0}`, `子进程 ${kids}`,
  ].join("  ");
}

// ---------- 读段和订阅 ----------

interface Segment {
  rows: { seq: number; message: any }[];
  segment: number;
  messages: number;
}

/** 读一段：不给段号就是当前段。 */
async function readSegment(pipe: string, id: string, segment?: number): Promise<Segment> {
  const rows: Segment["rows"] = [];
  let end: { segment: number; messages: number } | null = null;
  let error: string | null = null;
  await ask(pipe, { op: "history", process: id, ...(segment === undefined ? {} : { segment }) }, (r) => {
    if (r.type === "message") rows.push({ seq: r.seq, message: r.message });
    else if (r.type === "end") end = { segment: r.segment, messages: r.messages };
    else if (r.type === "error") error = String(r.message);
    return end !== null || error !== null;
  }, "history 是只读的，可以重发。");
  if (error !== null) return withIdHint(pipe, new Exit(1, error));
  if (end === null) throw new Exit(3, "服务没读完就断开了，可以重发。");
  return { rows, ...(end as { segment: number; messages: number }) };
}

/** 全部进程的投影（`ps`）。 */
async function allProcs(pipe: string): Promise<any[]> {
  let procs: any[] | undefined;
  let error: string | null = null;
  await ask(pipe, { op: "ps" }, (r) => {
    if (r.type === "ps") procs = r.processes;
    else if (r.type === "error") error = String(r.message);
    return procs !== undefined || error !== null;
  }, "ps 是只读的，可以重发。");
  if (error !== null) throw new Exit(1, error);
  if (procs === undefined) throw new Exit(3, "服务没回快照就断开了，可以重发。");
  return procs;
}

/** 一个进程的 `self`、投影的 `now`，和它在跑的子进程数。找不到是退出码 1，列候选。 */
async function lookup(pipe: string, id: string): Promise<{ self: any; now: number; kids: number }> {
  const mine = (await allProcs(pipe)).find((x) => x.self.id === id);
  if (mine === undefined) return withIdHint(pipe, new Exit(1, `没有这个进程：${id}`));
  return { self: mine.self, now: mine.now, kids: mine.children?.length ?? 0 };
}

/** 这一轮停了以后还会唤醒它的事：任务和子进程。 */
function pendingText(jobs: number, kids: number): string {
  return [jobs > 0 ? `${jobs} 个任务` : "", kids > 0 ? `${kids} 个子进程` : ""].filter((s) => s !== "").join("、");
}

const JOB_COMMAND_SHOWN = 80;

/**
 * 任务（`self.jobs`）每个一行：任务号、已跑多久、正在结束、命令（压成一行，超长截断）、输出文件的完整路径。
 * 输出文件在 `<root>\<进程 ID>.<createdAt>\<n>.log`（D117）；`createdAt` 是 `now - self.age`，整数，精确。`root` 是 `~/.tau/extras/shell`。
 */
export function jobLines(self: any, now: number, root: string): string[] {
  const dir = path.join(root, `${String(self.id)}.${now - self.age}`);
  return (self.jobs ?? []).map((j: any) => {
    const cmd = String(j.command).replace(/\s+/g, " ").trim();
    const shown = [...cmd].length > JOB_COMMAND_SHOWN ? `${[...cmd].slice(0, JOB_COMMAND_SHOWN - 1).join("")}…` : cmd;
    return `任务 ${j.n}  已跑 ${ago(j.age)}${j.stopping === true ? "  正在结束" : ""}  ${shown}  ${path.join(dir, `${j.n}.log`)}`;
  });
}

// ---------- 命令 ----------

async function start(argv: string[], c: Ctx): Promise<number> {
  const p = parse(argv, { flags: ["no-memory"], values: ["id", "workdir", "memory"], multi: ["image"] });
  const [preset, ...task] = p.rest;
  if (preset === undefined) throw usage("tx start 要预设和任务：tx start [--id X] [--workdir D] [--memory NS|--no-memory] [--image P]... <预设> <任务|->。预设用 tx presets 看。");
  const id = checkId(p.values.get("id") ?? genId());
  const memory = memoryOpt(p);
  const text = await bodyOf(task, "任务");
  const workdir = p.values.get("workdir");
  const imgs = images(p.multi.get("image"), c.cwd);
  const req = {
    op: "start",
    preset,
    text,
    id,
    ...(workdir === undefined ? {} : { workdir: winPath(workdir, c.cwd) }),
    ...(memory === undefined ? {} : { memory }),
    ...(imgs === undefined ? {} : { images: imgs }),
  };
  try {
    await receipt(c.pipe, req, `进程 ID 是 ${id}：用 tx ps ${id} 查它有没有建好，建好了就接着用，不要重发。`);
  } catch (e) {
    if (e instanceof Exit && e.code === 3) err(`进程 ID 是 ${id}\n`);
    if (e instanceof Exit && e.code === 1) throw new Exit(1, `${e.message}${await presetHint(preset)}`);
    throw e;
  }
  out(`${id}\n`);
  return 0;
}

async function post(argv: string[], c: Ctx): Promise<number> {
  const p = parse(argv, { flags: ["handoff"], multi: ["image"] });
  const [rawProc, ...msg] = p.rest;
  if (rawProc === undefined) throw usage("tx post 要进程和消息：tx post [--image P]... [--handoff] <进程> <消息|->。");
  const proc = oneId([rawProc], "tx post ");
  const text = await bodyOf(msg);
  const imgs = images(p.multi.get("image"), c.cwd);
  const req = { op: "send", process: proc, text, ...(p.flags.has("handoff") ? { handoff: true } : {}), ...(imgs === undefined ? {} : { images: imgs }) };
  await receipt(c.pipe, req, `用 tx ps ${proc} 看信有没有到：进程在运行，再发一遍会多一封。`).catch((e) => withIdHint(c.pipe, e));
  out(`已寄给 ${proc}\n`);
  return 0;
}

/** stop 和 rm：对每个进程发一个请求，失败的汇总到最后。 */
function each(op: "stop" | "remove", done: string) {
  return async (argv: string[], c: Ctx): Promise<number> => {
    const p = parse(argv, {});
    const failed: string[] = [];
    let code = 1;
    const targets = ids(p.rest);
    if (targets.length === 0) throw usage(`tx ${op === "stop" ? "stop" : "rm"} 要至少一个进程 ID。`);
    for (const id of targets) {
      try {
        await receipt(c.pipe, { op, process: id }, `用 tx ps ${id} 看结果。`);
        out(`${done} ${id}\n`);
      } catch (e) {
        if (!(e instanceof Exit) || e.code === 2) throw e;
        if (e.code === 3) code = 3;
        failed.push(`${id}：${e.message}`);
      }
    }
    if (failed.length > 0) throw new Exit(code, `${failed.join("\n")}\n${await idHint(c.pipe)}`);
    return 0;
  };
}

async function fork(argv: string[], c: Ctx): Promise<number> {
  const p = parse(argv, { flags: ["no-memory"], values: ["before", "preset", "id", "workdir", "memory"] });
  const proc = oneId(p.rest, "tx fork ");
  const before = intOpt(p, "before", 0);
  const id = checkId(p.values.get("id") ?? genId());
  const preset = p.values.get("preset");
  const workdir = p.values.get("workdir");
  const memory = memoryOpt(p);
  const req = {
    op: "fork",
    process: proc,
    id,
    ...(before === undefined ? {} : { before }),
    ...(preset === undefined ? {} : { preset }),
    ...(workdir === undefined ? {} : { workdir: winPath(workdir, c.cwd) }),
    ...(memory === undefined ? {} : { memory }),
  };
  try {
    await receipt(c.pipe, req, `新进程的 ID 是 ${id}：用 tx ps ${id} 查它有没有建好，不要重发。`);
  } catch (e) {
    if (e instanceof Exit && e.code === 3) err(`进程 ID 是 ${id}\n`);
    return withIdHint(c.pipe, e);
  }
  out(`${id}\n`);
  return 0;
}

/** 读目标文件；读不了（ID 不合法、没有、坏了）是 null。 */
function goalOf(id: string): Goal | null {
  try {
    return readGoal(id);
  } catch {
    return null;
  }
}

/** 目标还在进行：桥会续跑它，这一轮停了不算结束。 */
const goalRunning = (id: string): boolean => {
  const g = goalOf(id);
  return g !== null && g.text !== undefined && g.status === "run";
};

const GOAL_RUNNING_TEXT = "目标还在进行，桥会续跑它";

/** 结果后面多写的一行：目标的状态、结束的种类和理由。没有目标、已收起的不写。 */
function goalLineOf(id: string): string | null {
  const g = goalOf(id);
  return g === null || g.cleared === true ? null : goalStateLine(g);
}

interface Seen {
  id: string;
  preset?: string;
  phase?: any;
  gone?: boolean;
  /** 任务数（`self.jobs`）。 */
  bg: number;
  /** 在跑的子进程数；还没查到是 undefined。只在这一轮停了、没有任务时才查。 */
  kids?: number;
}

/** 这一轮停了（带结束原因的 idle），而且没有任务在跑。 */
const stopped = (s: Seen): boolean => s.phase !== undefined && phaseText(s.phase).ended && s.bg === 0;
/** 结束：被删了，或者停了、没有任务、也没有子进程在跑、目标也不在进行。 */
const finished = (s: Seen): boolean => s.gone === true || (stopped(s) && s.kids === 0 && !goalRunning(s.id));
const KIDS_POLL_MS = 1000;

/** 没结束的状态：停了但还有任务或子进程，写清楚，不然写阶段。 */
function statusOf(s: Seen): string {
  if (s.phase === undefined) return "还没读到";
  const t = phaseText(s.phase);
  const pend = pendingText(s.bg, s.kids ?? 0);
  if (t.ended && pend !== "") return `这一轮停了，但还有 ${pend}在跑，跑完会唤醒它${goalRunning(s.id) ? `；${GOAL_RUNNING_TEXT}` : ""}`;
  if (t.ended && goalRunning(s.id)) return `这一轮停了，${GOAL_RUNNING_TEXT}`;
  if (t.ended) return "这一轮停了，还在确认有没有子进程在跑";
  return t.text;
}

async function wait(argv: string[], c: Ctx): Promise<number> {
  const p = parse(argv, { flags: ["any"], values: ["timeout"] });
  const targets = ids(p.rest);
  if (targets.length === 0) throw usage("tx wait 要至少一个进程 ID：tx wait [--any] [--timeout 秒] <进程>...。");
  const seconds = intOpt(p, "timeout", 1) ?? DEFAULT_WAIT_SECONDS;
  const any = p.flags.has("any");
  const seen = new Map<string, Seen>(targets.map((id) => [id, { id, bg: 0 }]));
  const unread = (): boolean => targets.some((id) => seen.get(id)!.phase === undefined && seen.get(id)!.gone !== true);
  const enough = (): boolean => (any ? targets.some((id) => finished(seen.get(id)!)) : targets.every((id) => finished(seen.get(id)!)));
  const ctl = new AbortController();
  let satisfied = false;
  let grace: ReturnType<typeof setTimeout> | undefined;
  const missing: string[] = [];
  let failure: Exit | null = null;
  /** 够了，但有的进程还没读到状态：最多再等 1 秒让它们读到，输出里就不会写“还没读到”。 */
  const check = (): void => {
    if (!enough()) return;
    satisfied = true;
    if (!unread()) ctl.abort();
    else grace ??= setTimeout(() => ctl.abort(), 1000);
  };
  /** 查在跑的子进程数（投影里的 `children`：parent 是它、不处于 idle）。 */
  const asking = new Set<string>();
  const refreshKids = (id: string): void => {
    if (asking.has(id) || ctl.signal.aborted) return;
    asking.add(id);
    lookup(c.pipe, id).then(({ kids }) => {
      const s = seen.get(id)!;
      if (stopped(s)) s.kids = kids;
      check();
    }, (e: Exit) => {
      failure ??= e;
      ctl.abort();
    }).finally(() => asking.delete(id));
  };
  const timer = setTimeout(() => ctl.abort(), seconds * 1000);
  /** 停了但还有子进程时，子进程结束不一定有信给它：隔一会儿再查。目标在桥里结束没有阶段变化，也靠这一查发现。 */
  const poll = setInterval(() => {
    for (const id of targets) if (stopped(seen.get(id)!) && (seen.get(id)!.kids ?? 0) > 0) refreshKids(id);
    check();
  }, KIDS_POLL_MS);
  await Promise.all(targets.map((id) => ask(c.pipe, { op: "watch", process: id }, (r) => {
    const s = seen.get(id)!;
    if (r.type === "update") {
      s.phase = r.self?.phase;
      s.preset = r.self?.preset;
      s.bg = r.self?.jobs?.length ?? 0;
      s.kids = undefined;
      if (stopped(s)) refreshKids(id);
    } else if (r.type === "removed") s.gone = true;
    else if (r.type === "error") {
      if (String(r.message).startsWith("没有这个进程")) missing.push(id);
      else failure ??= new Exit(1, String(r.message));
      ctl.abort();
      return true;
    }
    check();
    return false;
  }, "wait 只读，可以重发。", ctl.signal).catch((e: Exit) => {
    failure ??= e;
    ctl.abort();
  })));
  clearTimeout(timer);
  clearTimeout(grace);
  clearInterval(poll);
  if (failure !== null) throw failure;
  if (missing.length > 0) throw new Exit(1, `这些不是现有的进程 ID：${missing.join("、")}。拼错了就照下面的改；如果它已经被删除，不用再等。\n${await idHint(c.pipe)}`);
  if (!satisfied && !ctl.signal.aborted) throw new Exit(3, "服务断开了，可以重发。");
  const parts = await Promise.all(targets.map(async (id) => {
    const s = seen.get(id)!;
    const head = `## ${id}（${s.preset ?? "?"}）`;
    if (s.gone) return `${head}已被删除`;
    if (!finished(s)) return `${head}\n状态：${statusOf(s)}`;
    const reply = await readSegment(c.pipe, id).then((seg) => finalOf(seg.rows.map((r) => r.message))).catch((e: Error) => `（读不到回复：${e.message}）`);
    const line = goalLineOf(id);
    return `${head}${endedLabel(s.phase.ended)}\n${reply === "" ? "（没有回复文字）" : reply}${line === null ? "" : `\n${line}`}`;
  }));
  out(`${parts.join("\n\n")}\n`);
  if (satisfied) return 0;
  err(`等了 ${seconds} 秒，${any ? "还没有进程结束" : "还没全部结束"}。可以再 tx wait，或者先做别的。\n`);
  return 4;
}

async function result(argv: string[], c: Ctx): Promise<number> {
  const id = oneId(parse(argv, {}).rest, "tx result ");
  const { self, kids } = await lookup(c.pipe, id);
  const t = phaseText(self.phase);
  if (!t.ended) {
    err(`进程 ${id} 还没有结果：${t.text}。用 tx wait ${id} 等。\n`);
    return 4;
  }
  const seg = await readSegment(c.pipe, id);
  const reply = finalOf(seg.rows.map((r) => r.message));
  if (reply !== "") out(`${reply}\n`);
  const line = goalLineOf(id);
  if (line !== null) out(`${line}\n`);
  const bg = self.jobs?.length ?? 0;
  const goalOn = goalRunning(id);
  if (bg > 0 || kids > 0) {
    err(`回复可能还会变：这一轮停了，但还有 ${pendingText(bg, kids)}在跑，跑完会唤醒它${goalOn ? `；${GOAL_RUNNING_TEXT}` : ""}。用 tx wait ${id} 等。\n`);
    return 4;
  }
  if (goalOn) {
    err(`回复可能还会变：这一轮停了，${GOAL_RUNNING_TEXT}。用 tx wait ${id} 等。\n`);
    return 4;
  }
  if (self.phase.ended === "done") return 0;
  err(`[本轮结束：${endedLabel(self.phase.ended)}]\n`);
  return 1;
}

async function ps(argv: string[], c: Ctx): Promise<number> {
  const want = ids(parse(argv, {}).rest);
  const procs = await allProcs(c.pipe);
  const rows = want.length === 0 ? procs : want.map((id) => procs.find((x) => x.self.id === id) ?? id);
  const bad = rows.filter((r): r is string => typeof r === "string");
  if (bad.length > 0) throw new Exit(1, `没有这些进程：${bad.join("、")}。\n${await idHint(c.pipe)}`);
  out(rows.length === 0 ? "没有进程。\n" : `${rows.map((x) => psLine(x.self, x.children?.length ?? 0)).join("\n")}\n`);
  return 0;
}

async function history(argv: string[], c: Ctx): Promise<number> {
  const p = parse(argv, { values: ["segment", "last"] });
  const id = oneId(p.rest, "tx history ");
  const segment = intOpt(p, "segment", 1);
  const last = intOpt(p, "last", 1) ?? DEFAULT_LAST;
  const seg = await readSegment(c.pipe, id, segment);
  const rows = seg.rows.slice(-last);
  if (rows.length === 0) out(`进程 ${id} 的第 ${seg.segment} 段还没有消息。\n`);
  else out(`进程 ${id}，第 ${seg.segment} 段共 ${seg.messages} 条，最后 ${rows.length} 条（--last 改条数，--segment 选段）：\n\n${rows.map(describe).join("\n\n")}\n`);
  return 0;
}

/** 一个进程的任务（放手了、还没收到结束通知的命令）：每个一行，最后是输出文件。 */
async function jobs(argv: string[], c: Ctx): Promise<number> {
  const id = oneId(parse(argv, {}).rest, "tx jobs ");
  const { self, now } = await lookup(c.pipe, id);
  const lines = jobLines(self, now, extrasDir("shell"));
  out(lines.length === 0 ? `进程 ${id} 没有任务。\n` : `${lines.join("\n")}\n`);
  return 0;
}

/** 要求结束一个任务。死讯作为通知回到进程。空闲、上一轮正常结束或还没跑过的进程会被叫醒；上一轮被停止、步数用完或出错的只记下通知，不叫醒。 */
async function jobStop(argv: string[], c: Ctx): Promise<number> {
  const [rawProc, rawJob, ...extra] = parse(argv, {}).rest;
  if (rawProc === undefined || rawJob === undefined || extra.length > 0) throw usage("tx job-stop 要进程和任务号：tx job-stop <进程> <任务号>。任务号用 tx jobs 看。");
  const id = oneId([rawProc], "tx job-stop ");
  const job = Number(rawJob);
  if (!/^\d+$/.test(rawJob) || !Number.isSafeInteger(job)) throw usage(`任务号要是整数，收到“${rawJob}”。`);
  const { self } = await lookup(c.pipe, id);
  const mine: number[] = (self.jobs ?? []).map((j: any) => j.n);
  if (!mine.includes(job)) throw new Exit(1, `进程 ${id} 没有任务 ${job}（可能已经结束）。${mine.length > 0 ? `现有的任务：${mine.join("、")}。` : "它现在没有任务。"}`);
  await receipt(c.pipe, { op: "job_stop", process: id, job }, `用 tx jobs ${id} 看任务还在不在，再决定要不要重发。`);
  out(`已要求结束任务 ${job}：结果会作为通知回到进程 ${id}。\n`);
  return 0;
}

// ---------- 目标（D123） ----------

const GOAL_USAGE = "tx goal 的用法：set <进程> <目标|->、show <进程>、end <进程> [理由]、resume <进程>、clear <进程>。";

/** 把目标操作的失败变成带退出码的 Exit：参数不对是 2，没有进程列候选，连不上是 2，连上以后断了是 3，别的是 1。 */
async function goalCall<T>(c: Ctx, lost: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof GoalError) {
      if (e.kind === "bad") throw usage(e.message);
      if (e.kind === "nope") return withIdHint(c.pipe, new Exit(1, e.message));
      throw new Exit(1, e.message);
    }
    if (e instanceof ConnectError) throw new Exit(2, `${e.message}。先运行 tau serve。`);
    const m = e instanceof Error ? e.message : String(e);
    if (/^(连接出错|没有拿到回执|读进程记录被中断)/.test(m)) throw new Exit(3, `${m}。${lost}`);
    throw new Exit(1, m);
  }
}

const STEP_MARK = { done: "x", now: ">", todo: " " } as const;

/** `tx goal show` 的文字。 */
export function goalText(id: string, g: Goal | null): string {
  if (g === null || (g.text === undefined && g.steps.length === 0)) return `进程 ${id} 没有目标。`;
  const lines: string[] = [];
  if (g.text === undefined) lines.push(`进程 ${id} 没有目标，只有步骤清单。`);
  else {
    lines.push(`进程 ${id} 的目标：`, g.text, `设定者：${g.by === "model" ? "模型" : "用户"}`);
    if (g.status === "ended" && g.end !== undefined) lines.push(`状态：已结束 · ${KIND_ZH[g.end.kind]}`, `理由：${g.end.reason}`);
    else lines.push("状态：进行中");
    if (g.cleared === true) lines.push("已收起：目标文件不在会话的上下文文件里。");
  }
  if (g.steps.length > 0) {
    const done = g.steps.filter((s) => s.status === "done").length;
    lines.push(`步骤（做完 ${done}/${g.steps.length}）：`, ...g.steps.map((s) => `  [${STEP_MARK[s.status]}] ${s.text}`));
  }
  if (g.text !== undefined) lines.push(`续跑：${g.resumes.length} 次`);
  return lines.join("\n");
}

async function goal(argv: string[], c: Ctx): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === undefined || !["set", "show", "end", "resume", "clear"].includes(sub)) throw usage(`${sub === undefined ? "tx goal 要子命令。" : `不认识的子命令 ${sub}。`}${GOAL_USAGE}`);
  const p = parse(rest, {});
  const [rawProc, ...more] = p.rest;
  if (rawProc === undefined) throw usage(`tx goal ${sub} 要进程 ID。${GOAL_USAGE}`);
  const proc = oneId([rawProc], `tx goal ${sub} `);
  const op = { pipe: c.pipe, pid: proc };
  if (sub === "show") {
    if (more.length > 0) throw usage("tx goal show 只要一个进程 ID。");
    out(`${goalText(proc, goalOf(proc))}\n`);
    return 0;
  }
  if (sub === "set") {
    const text = await bodyOf(more, "目标");
    const a = await goalCall(c, "信可能没寄到：用 tx goal show 看目标，重设一次无害。", () => setGoalByUser(op, text));
    if (a.pending) err("目标文件下一次换段才进系统提示词，这一段靠这封信。\n");
    if (a.warn !== undefined) err(`注：${a.warn}\n`);
    out(`已给 ${proc} 设目标\n`);
    return 0;
  }
  if (sub === "end") {
    const reason = more.join(" ").trim();
    await goalCall(c, "目标可能已经结束：用 tx goal show 看。", () => endGoalByUser(op, reason === "" ? undefined : reason));
    out(`已结束 ${proc} 的目标\n`);
    return 0;
  }
  if (more.length > 0) throw usage(`tx goal ${sub} 只要一个进程 ID。`);
  if (sub === "resume") {
    const r = await goalCall(c, "续跑信可能没寄到：用 tx goal show 看，再试一次无害。", () => resumeGoal(op));
    if (r.pending) err("目标文件下一次换段才进系统提示词，这一段靠这封信。\n");
    if (r.warn !== undefined) err(`注：${r.warn}\n`);
    out(`${proc} 的目标接着跑（续跑 ${String(r.n).padStart(2, "0")}）\n`);
    return 0;
  }
  const r = await goalCall(c, "用 tx goal show 看有没有收起。", () => clearGoal(op));
  if (r.pending) err("目标文件下一次换段才从系统提示词里拿掉。\n");
  out(`已收起 ${proc} 的目标\n`);
  return 0;
}

async function presets(argv: string[]): Promise<number> {
  parse(argv, {});
  const rows = await listPresets(presetsDir()).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return [];
    throw e;
  });
  out(rows.length === 0 ? "没有预设。预设是 ~/.tau/presets/<id>.md，直接写文件。\n" : `${rows.map((r) => `${r.id}  ${r.summary === "" ? "（正文是空的）" : r.summary}`).join("\n")}\n`);
  return 0;
}

/** 任意线协议请求：回复一行一行原样写出，直到服务关闭连接；`--timeout` 到点截断（给 watch 用）。 */
async function req(argv: string[], c: Ctx): Promise<number> {
  const p = parse(argv, { values: ["timeout"] });
  const seconds = intOpt(p, "timeout", 1);
  const text = await bodyOf(p.rest, "请求");
  let request: unknown;
  try {
    request = JSON.parse(text);
  } catch {
    throw usage("请求不是合法的 JSON。例子：tx req '{\"op\":\"ps\"}'");
  }
  if (typeof request !== "object" || request === null || Array.isArray(request) || typeof (request as { op?: unknown }).op !== "string") throw usage("请求要是带 op 的 JSON 对象。例子：tx req '{\"op\":\"ps\"}'");
  const ctl = new AbortController();
  const timer = seconds === undefined ? undefined : setTimeout(() => ctl.abort(), seconds * 1000);
  let replies = 0;
  let errors = 0;
  await ask(c.pipe, request as Record<string, unknown>, (r) => {
    replies++;
    if (r?.type === "error") errors++;
    out(`${JSON.stringify(r)}\n`);
  }, "请求可能已经提交。先查状态再决定要不要重发。", ctl.signal);
  clearTimeout(timer);
  if (ctl.signal.aborted) return 4;
  if (replies === 0) throw new Exit(3, "连接关了，没收到回复，结果未知。请求可能已经提交：先查状态再决定要不要重发。");
  return errors > 0 ? 1 : 0;
}

export const COMMANDS: Record<string, (argv: string[], c: Ctx) => Promise<number>> = {
  start,
  post,
  wait,
  result,
  ps,
  jobs,
  "job-stop": jobStop,
  history,
  stop: each("stop", "已发出停止"),
  rm: each("remove", "已删除"),
  fork,
  goal,
  presets,
  req,
};
